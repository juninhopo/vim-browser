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
      // Use a real native macOS NSEvent click so isTrusted === true (works on YouTube Skip Ad,
      // Shadow DOM buttons, OAuth tabs, and anti-bot controls that ignore synthetic el.click()).
      const r = item.rect;
      if (r && r.width > 0 && r.height > 0) {
        const cx = r.left + r.width * 0.5;
        const cy = r.top + r.height * 0.5;
        ipcSend({ type: "native_click", x: cx, y: cy });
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

  function wakeVideoPlayerControls() {
    const videos = queryAllDeep("video");
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      if (rect.width < 100 || rect.height < 80) continue;
      const target =
        (v.closest &&
          v.closest("#movie_player, .html5-video-player, .video-player, [data-a-target='video-player']")) ||
        v;
      try {
        if (target.classList && target.classList.contains("ytp-autohide")) {
          target.classList.remove("ytp-autohide");
        }
        const ev = new MouseEvent("mousemove", {
          bubbles: true,
          cancelable: true,
          clientX: Math.round(rect.left + rect.width * 0.5),
          clientY: Math.round(rect.bottom - 24),
        });
        target.dispatchEvent(ev);
        v.dispatchEvent(ev);
      } catch (_) {}
    }
  }

  function startHints(action) {
    if (!hud) mountHud();
    toggleHelp(false);
    cancelHints(false);

    if (action === "click") {
      wakeVideoPlayerControls();
    }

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
      action === "save_image" ||
      action === "scan_qr" ||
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

    hud.hintsLayer.replaceChildren();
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
      state.hints.typed += ch;
      updateHintsFilter();
    }
  }

