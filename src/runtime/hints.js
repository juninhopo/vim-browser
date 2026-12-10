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
    // Inline links/spans wrapped across a line break can start with a 0-width ghost line-box
    // on the previous line, pulling getBoundingClientRect().top way above the actual text.
    if (typeof el.getClientRects === "function") {
      const rects = el.getClientRects();
      if (rects.length > 1) {
        for (let i = 0; i < rects.length; i++) {
          const cr = rects[i];
          if (cr.width >= 2 && cr.height >= 2) {
            r = cr;
            break;
          }
        }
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
      '[contenteditable="true"]',
      '[contenteditable=""]',
      '[role="textbox"]',
      '[role="searchbox"]',
      '[role="combobox"]',
      "summary",
      "label[for]",
      'label:has(input[type="radio"], input[type="checkbox"])',
      '[role="button"]',
      '[role="link"]',
      '[role="tab"]',
      '[role="menuitem"]',
      '[role="menuitemcheckbox"]',
      '[role="menuitemradio"]',
      '[role="option"]',
      '[role="treeitem"]',
      '[role="listitem"][tabindex]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="switch"]',
      '[jsaction*="click"]',
      "[data-challengetype]",
      "[onclick]",
      '[tabindex]:not([tabindex="-1"])',
    ].join(",");

    const nodes = queryAllDeep(selector).filter(
      (el) => el.getAttribute && el.getAttribute("aria-disabled") !== "true"
    );

    // Also include React/Next.js/Angular clickable table rows, list items, cards, and href-less <a> links
    // that use synthetic onClick/(click) + `cursor: pointer` without semantic href/button/role/tabindex.
    const pointerRows = queryAllDeep(
      'a:not([href]), tbody tr, [role="row"], [role="listitem"], [data-slot="table-row"], li, article, label'
    );
    for (const el of pointerRows) {
      if (hud && (el === hud.host || hud.host.contains(el))) continue;
      if (el.getAttribute && el.getAttribute("aria-disabled") === "true") continue;
      if (window.getComputedStyle(el).cursor === "pointer") {
        nodes.push(el);
      }
    }

    // Also include non-semantic clickable controls (e.g. <div/span/p style="cursor:pointer">)
    // such as custom dropdown menus (Apple Developer account popover, cookie banners, modals).
    const pointerLeaves = queryAllDeep("div, span, p");
    for (const el of pointerLeaves) {
      if (hud && (el === hud.host || hud.host.contains(el))) continue;
      if (el.children.length > 2) continue;
      const txt = (el.textContent || "").trim();
      if (txt.length === 0 || txt.length > 90) continue;
      if (el.getAttribute && el.getAttribute("aria-disabled") === "true") continue;
      if (window.getComputedStyle(el).cursor === "pointer") {
        nodes.push(el);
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
      const rawHref = el.href;
      const href =
        typeof rawHref === "string"
          ? rawHref
          : (rawHref && typeof rawHref.baseVal === "string" ? rawHref.baseVal : "") ||
            (el.getAttribute && el.getAttribute("href")) ||
            "";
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

    for (const canvas of queryAllDeep("canvas")) {
      if (hud && hud.host.contains(canvas)) continue;
      if (!isVisible(canvas, 40)) continue;
      addIfUnique(canvas, canvas.getBoundingClientRect(), { kind: "canvas" });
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

    if (action === "hover") {
      const r = item.rect;
      if (r && r.width > 0 && r.height > 0) {
        const cx = r.left + r.width * 0.5;
        const cy = r.top + r.height * 0.5;
        if (el) {
          const opts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };
          try {
            if (typeof PointerEvent === "function") {
              el.dispatchEvent(new PointerEvent("pointerenter", opts));
              el.dispatchEvent(new PointerEvent("pointerover", opts));
              el.dispatchEvent(new PointerEvent("pointermove", opts));
            }
            el.dispatchEvent(new MouseEvent("mouseenter", opts));
            el.dispatchEvent(new MouseEvent("mouseover", opts));
            el.dispatchEvent(new MouseEvent("mousemove", opts));
          } catch (_) {}
        }
        ipcSend({ type: "native_hover", x: cx, y: cy });
        showToast("Hovered — press f to click revealed buttons", 1800);
      }
      return;
    }

    if (action === "click") {
      if (el && isEditable(el)) {
        state.allowInsert = true;
        el.focus();
        setMode(MODES.INSERT);
        return;
      }
      const link = el && el.closest ? el.closest("a[href]") : null;
      if (link && link.target === "_blank" && link.href && !link.href.startsWith("javascript:")) {
        ipcSend({ type: "new_tab", url: link.href });
        return;
      }
      // Use a real native macOS NSEvent click when the target center actually hits `el`
      // (so isTrusted === true for YouTube Skip Ad, Shadow DOM, OAuth, cross-origin iframes).
      // If `el` is a same-document element whose bounding box center doesn't hit `el`
      // (e.g. Gmail's "Fechar" Closure span with oversized wrapper rect), dispatch directly on `el`.
      const r = item.rect;
      if (r && r.width > 0 && r.height > 0) {
        let cx = r.left + r.width * 0.5;
        let cy = r.top + r.height * 0.5;
        if (el) {
          const hitCenter = document.elementFromPoint(cx, cy);
          const hitsEl = (h) => h && (h === el || el.contains(h) || h.contains(el));
          if (!hitsEl(hitCenter)) {
            const altX = r.left + Math.min(r.width * 0.5, 16);
            const altY = r.top + Math.min(r.height * 0.5, 10);
            if (hitsEl(document.elementFromPoint(altX, altY))) {
              cx = altX;
              cy = altY;
            } else {
              el.focus && el.focus();
              const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
              el.dispatchEvent(new MouseEvent("mousedown", opts));
              el.dispatchEvent(new MouseEvent("mouseup", opts));
              el.click();
              return;
            }
          }
        }
        ipcSend({ type: "native_click", x: cx, y: cy });
        return;
      }
      el && el.focus && el.focus();
      el && el.click();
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

    if (action === "copy_text") {
      const text = ((el && (el.innerText || el.textContent)) || (meta && meta.text) || "").trim();
      if (!text) {
        showToast("Empty text block", 1600, true);
        return;
      }
      ipcSend({ type: "copy_text", text });
      const preview = text.replace(/\s+/g, " ").slice(0, 56);
      showToast(`Copied: "${preview}${text.length > 56 ? "…" : ""}"`);
      return;
    }

    if (action === "scroll_pick") {
      if (!el) return;
      state.activeScrollEl = el;
      if (!meta.isRoot) flashScrollTarget(el);
      showToast(`Scroll area locked: ${meta.label}`, 2000);
      updateScrollIndicator();
      return;
    }

    if (action === "visual_pick") {
      if (!el) return;
      const sel = window.getSelection();
      if (!sel) return;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
        acceptNode(n) {
          return n.nodeValue && n.nodeValue.trim()
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_REJECT;
        },
      });
      const textNode = walker.nextNode();
      if (!textNode) {
        showToast("No selectable text in block", 1600, true);
        return;
      }
      const raw = textNode.nodeValue || "";
      const start = Math.max(0, raw.search(/\S/));
      const range = document.createRange();
      range.setStart(textNode, start);
      range.setEnd(textNode, Math.min(raw.length, start + 1));
      sel.removeAllRanges();
      sel.addRange(range);
      try {
        sel.modify("extend", "forward", "word");
      } catch (_) {}
      enterVisualMode(false);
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
      return;
    }

    if (action === "save_image") {
      showToast("Saving image...", 1500);
      if (meta.kind === "svg") {
        svgToPngDataUrl(el)
          .then((dataUrl) => ipcSend({ type: "save_image_base64", data_url: dataUrl }))
          .catch((err) => showToast(`Save SVG failed: ${err.message}`, 3000, true));
        return;
      }
      const url = meta.url;
      if (url.startsWith("data:")) {
        ipcSend({ type: "save_image_base64", data_url: url });
        return;
      }
      if (url.startsWith("blob:")) {
        try {
          const dataUrl = blobImgToPngDataUrl(el);
          ipcSend({ type: "save_image_base64", data_url: dataUrl });
        } catch (err) {
          showToast(`Save blob image failed: ${err.message}`, 3000, true);
        }
        return;
      }
      ipcSend({ type: "save_image", url, referer: window.location.href });
      return;
    }

    if (action === "scan_qr") {
      showToast("Scanning QR code...", 1500);
      if (meta.kind === "svg") {
        svgToPngDataUrl(el)
          .then((dataUrl) => ipcSend({ type: "scan_qr_base64", data_url: dataUrl }))
          .catch((err) => showToast(`QR rasterize failed: ${err.message}`, 3000, true));
        return;
      }
      if (meta.kind === "canvas") {
        try {
          const dataUrl = el.toDataURL("image/png");
          ipcSend({ type: "scan_qr_base64", data_url: dataUrl });
        } catch (err) {
          showToast(`QR canvas read failed: ${err.message}`, 3000, true);
        }
        return;
      }
      const url = meta.url;
      if (url.startsWith("data:")) {
        ipcSend({ type: "scan_qr_base64", data_url: url });
        return;
      }
      if (url.startsWith("blob:")) {
        try {
          const dataUrl = blobImgToPngDataUrl(el);
          ipcSend({ type: "scan_qr_base64", data_url: dataUrl });
        } catch (err) {
          showToast(`QR blob read failed: ${err.message}`, 3000, true);
        }
        return;
      }
      ipcSend({ type: "scan_qr_image", url, referer: window.location.href });
    }
  }

  const wokenVideoControls = [];

  function restoreWokenVideoControls() {
    while (wokenVideoControls.length > 0) {
      const item = wokenVideoControls.pop();
      try {
        item.el.style.opacity = item.prevOpacity;
        item.el.style.visibility = item.prevVisibility;
      } catch (_) {}
    }
  }

  function wakeVideoPlayerControls() {
    restoreWokenVideoControls();
    const videos = queryAllDeep("video");
    let wokeBigVideo = false;
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      if (rect.width < 100 || rect.height < 80) continue;
      if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth) {
        continue;
      }
      const cx = Math.round(rect.left + rect.width * 0.5);
      const cy = Math.round(rect.bottom - 24);
      if (rect.width >= 300 && rect.height >= 200) {
        wokeBigVideo = true;
        // Send a real native macOS mouseMoved event (isTrusted === true) so React players
        // like Netflix mount their auto-hidden controls bar before we collect hint targets.
        ipcSend({ type: "native_hover", x: cx, y: cy });
      }
      const targets = new Set([v]);
      const rootsToScan = new Set();

      // Walk up through both light DOM ancestors and Shadow DOM hosts so custom players
      // like Reddit's <shreddit-player-2> reveal their control bars when `f` is pressed.
      let cur = v;
      for (let depth = 0; depth < 6 && cur; depth++) {
        if (cur.classList && cur.classList.contains("ytp-autohide")) {
          cur.classList.remove("ytp-autohide");
        }
        const root = cur.getRootNode && cur.getRootNode();
        if (root && root !== document && root.querySelectorAll) {
          rootsToScan.add(root);
        }
        const tag = (cur.tagName || "").toLowerCase();
        if (
          cur.id === "movie_player" ||
          tag.includes("player") ||
          tag.includes("video") ||
          (cur.matches &&
            cur.matches(".html5-video-player, .video-player, [data-a-target='video-player']"))
        ) {
          targets.add(cur);
          rootsToScan.add(cur);
          if (cur.shadowRoot) rootsToScan.add(cur.shadowRoot);
        }
        cur = cur.parentElement || (root && root.host) || null;
      }

      const opts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };
      for (const target of targets) {
        try {
          if (typeof PointerEvent === "function") {
            target.dispatchEvent(new PointerEvent("pointerenter", opts));
            target.dispatchEvent(new PointerEvent("pointermove", opts));
          }
          target.dispatchEvent(new MouseEvent("mouseenter", opts));
          target.dispatchEvent(new MouseEvent("mousemove", opts));
        } catch (_) {}
      }

      // Reveal CSS :hover-hidden control bars (opacity: 0) inside video player containers
      // including nested Shadow DOMs (e.g. Reddit <shreddit-player> -> <shreddit-media-ui> -> .disappearing-controls).
      const seenWake = new Set();
      for (const scope of rootsToScan) {
        try {
          const candidates = queryAllDeep(
            '[class*="control" i], [part*="control" i], [class*="bottom" i], [class*="overlay" i], [class*="bar" i], button',
            scope
          );
          for (const el of candidates) {
            if (seenWake.has(el)) continue;
            const st = window.getComputedStyle(el);
            if (st.display === "none") continue;
            if (parseFloat(st.opacity) < 0.2 || st.visibility === "hidden") {
              const er = el.getBoundingClientRect();
              if (er.width >= 16 && er.height >= 16 && er.bottom <= rect.bottom + 20 && er.top >= rect.top - 20) {
                seenWake.add(el);
                wokenVideoControls.push({
                  el,
                  prevOpacity: el.style.opacity,
                  prevVisibility: el.style.visibility,
                });
                el.style.opacity = "1";
                el.style.visibility = "visible";
              }
            }
          }
        } catch (_) {}
      }
    }
    return wokeBigVideo;
  }

  let crossIframeHintSeq = 0;

  function collectCrossOriginIframeHints(callback) {
    const iframes = [];
    for (const f of queryAllDeep("iframe")) {
      const r = f.getBoundingClientRect();
      if (r.width < 20 || r.height < 20) continue;
      if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) {
        continue;
      }
      const st = window.getComputedStyle(f);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
        continue;
      }
      let crossOrigin = false;
      try {
        void f.contentDocument.body;
      } catch (_) {
        crossOrigin = true;
      }
      if (crossOrigin && f.contentWindow) {
        iframes.push({ frame: f, rect: r });
      }
    }
    if (iframes.length === 0) {
      callback([], []);
      return;
    }

    const reqId = ++crossIframeHintSeq;
    const collected = [];
    const coveredRects = [];
    let remaining = iframes.length;
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      window.removeEventListener("message", onMsg);
      callback(collected, coveredRects);
    };

    const onMsg = (ev) => {
      const data = ev.data;
      if (!data || data.__vimBrowserHintRes !== true || data.reqId !== reqId) return;
      const entry = iframes.find((it) => it.frame.contentWindow === ev.source);
      if (!entry) return;
      const fr = entry.rect;
      if (Array.isArray(data.rects) && data.rects.length > 0) {
        coveredRects.push(fr);
        for (const r of data.rects) {
          const left = fr.left + r.left;
          const top = fr.top + r.top;
          if (left + r.width < 0 || top + r.height < 0) continue;
          if (left > window.innerWidth || top > window.innerHeight) continue;
          collected.push({
            el: null,
            rect: {
              left,
              top,
              right: left + r.width,
              bottom: top + r.height,
              width: r.width,
              height: r.height,
            },
            meta: { crossIframe: true },
          });
        }
      }
      remaining--;
      if (remaining <= 0) finish();
    };

    window.addEventListener("message", onMsg);
    for (const it of iframes) {
      try {
        it.frame.contentWindow.postMessage({ __vimBrowserHintReq: true, reqId }, "*");
      } catch (_) {
        remaining--;
      }
    }
    if (remaining <= 0) {
      finish();
    } else {
      setTimeout(finish, 80);
    }
  }

  function collectTextTargets() {
    const selector =
      "p, h1, h2, h3, h4, h5, h6, pre, code, strong, b, li, blockquote, td, th, dt, dd, label, a, span, div";
    const blockTags = new Set([
      "P", "H1", "H2", "H3", "H4", "H5", "H6", "PRE", "BLOCKQUOTE", "LI", "TD", "TH", "DT", "DD", "STRONG", "B",
    ]);
    const raw = queryAllDeep(selector);
    const out = [];
    const seen = new Set();

    for (const el of raw) {
      if (hud && hud.host.contains(el)) continue;
      if (el.closest && el.closest("button, [role='button']")) continue;
      if (!isVisible(el, 8)) continue;
      const tag = el.tagName;

      // For generic containers (div/span/a/li/td), only pick them if they have direct non-whitespace
      // text nodes (avoids putting badges on huge page wrappers or layout tables).
      if (!blockTags.has(tag) && tag !== "CODE" && tag !== "LABEL") {
        let hasDirectText = false;
        for (const n of el.childNodes) {
          if (n.nodeType === Node.TEXT_NODE && n.nodeValue && n.nodeValue.trim().length >= 2) {
            hasDirectText = true;
            break;
          }
        }
        if (!hasDirectText) continue;
      }

      // Skip <pre> children <code> if <pre> itself will be picked, and skip <li>/<td> with nested blocks.
      if (tag === "CODE" && el.parentElement && el.parentElement.tagName === "PRE") continue;
      if ((tag === "LI" || tag === "TD") && el.querySelector("p, h1, h2, h3, pre, table")) continue;

      const text = (el.innerText || el.textContent || "").trim();
      if (text.length < 2) continue;

      const rect = getHintAnchorRect(el);
      if (rect.width < 12 || rect.height < 10) continue;
      if (rect.width > window.innerWidth * 0.98 && rect.height > window.innerHeight * 0.85) {
        continue;
      }
      const key = `${Math.round(rect.left / 10)}:${Math.round(rect.top / 10)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      out.push({ el, rect, meta: { text } });
      if (out.length >= 220) break;
    }

    return out;
  }

  function renderHintTargets(action, rawTargets) {
    if (rawTargets.length === 0) {
      const label =
        action === "click"
          ? "clickable elements"
          : action === "copy_link_url" || action === "open_new_tab"
            ? "links"
            : action === "copy_text" || action === "visual_pick"
              ? "text blocks"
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
      action === "save_image" ||
      action === "scan_qr" ||
      action === "open_image" ||
      action === "copy_image_url" ||
      action === "copy_text" ||
      action === "visual_pick" ||
      action === "scroll_pick" ||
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
      badgeEl.style.left = `${Math.max(2, Math.min(window.innerWidth - 28, rect.left))}px`;
      badgeEl.style.top = `${Math.max(2, Math.min(window.innerHeight - 20, rect.top))}px`;
      badgeEl.textContent = code.toUpperCase();
      frag.appendChild(badgeEl);

      return { code, el: target.el, rect, badgeEl, boxEl, meta: target.meta };
    });

    hud.hintsLayer.replaceChildren();
    hud.hintsLayer.appendChild(frag);
    hud.hintsLayer.style.display = "block";
    // If the page has an open native Top-Layer popover or modal <dialog>, promote hud.host
    // into the Top Layer while hints are visible so hint badges paint ABOVE it (e.g. Apple Developer menu).
    try {
      const hasTopLayer = Boolean(document.querySelector(":popover-open, dialog[open]"));
      if (hasTopLayer && typeof hud.host.showPopover === "function") {
        hud.host.setAttribute("popover", "manual");
        hud.host.style.margin = "0";
        hud.host.style.padding = "0";
        hud.host.style.border = "none";
        hud.host.style.background = "transparent";
        hud.host.style.width = "100vw";
        hud.host.style.height = "100vh";
        hud.host.showPopover();
      }
    } catch (_) {}

    state.hints = { action, typed: "", items, startScrollY: window.scrollY, openedAt: Date.now() };
    setMode(MODES.HINTS);
  }

  function startHints(action) {
    try {
      if (!hud) mountHud();
      toggleHelp(false);
      cancelHints(false);

      if (action === "click" || action === "hover") {
        const wokeBigVideo = action === "click" ? wakeVideoPlayerControls() : false;
        const runClickHints = () => {
          const baseTargets = collectClickableTargets();
          collectCrossOriginIframeHints((iframeTargets, coveredRects) => {
            // Filter out page elements sitting behind an active cross-origin iframe overlay
            // (e.g. Gmail's "Escolha o Chrome" or Account Switcher popup).
            const visibleBase =
              coveredRects.length === 0
                ? baseTargets
                : baseTargets.filter((t) => {
                    const cx = t.rect.left + t.rect.width * 0.5;
                    const cy = t.rect.top + t.rect.height * 0.5;
                    return !coveredRects.some(
                      (cr) => cx >= cr.left && cx <= cr.right && cy >= cr.top && cy <= cr.bottom
                    );
                  });
            renderHintTargets(action, [...iframeTargets, ...visibleBase]);
          });
        };
        if (wokeBigVideo) {
          setTimeout(runClickHints, 130);
        } else {
          runClickHints();
        }
        return;
      }

      let rawTargets = [];
      if (action === "copy_link_url" || action === "open_new_tab") rawTargets = collectLinkTargets();
      else if (action === "copy_text" || action === "visual_pick") rawTargets = collectTextTargets();
      else if (action === "scroll_pick") {
        rawTargets = collectAllScrollPanes().map((p) => ({
          el: p.el,
          rect: p.rect,
          meta: { isRoot: p.isRoot, canY: p.canY, canX: p.canX, label: scrollPaneLabel(p) },
        }));
      } else if (action === "inspect_pick") rawTargets = collectInspectableTargets();
      else rawTargets = collectImageTargets();

      renderHintTargets(action, rawTargets);
    } catch (err) {
      showToast(`Hints error: ${(err && err.message) || err}`, 3000, true);
    }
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
        item.badgeEl.textContent = "";
        if (matchedPart) {
          const m = document.createElement("span");
          m.className = "hint-matched";
          m.textContent = matchedPart;
          item.badgeEl.appendChild(m);
        }
        if (restPart) {
          item.badgeEl.appendChild(document.createTextNode(restPart));
        }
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
    restoreWokenVideoControls();
    if (hud && hud.host && hud.host.hasAttribute("popover")) {
      try {
        if (typeof hud.host.hidePopover === "function") hud.host.hidePopover();
      } catch (_) {}
      hud.host.removeAttribute("popover");
    }
    const wasInspectPick = state.hints && state.hints.action === "inspect_pick";
    if (hud && hud.hintsLayer) {
      hud.hintsLayer.replaceChildren();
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
      swallowNextKeyUp(e.key);
      swallowNextKeyUp(ch);
      state.hints.typed += ch;
      updateHintsFilter();
    }
  }

