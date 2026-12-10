  // -------------------- IN-PAGE FIND (PHASE 3) --------------------

  function ensureFindHighlightStyles() {
    if (document.querySelector("style[data-vim-browser-find]")) return;
    const style = document.createElement("style");
    style.setAttribute("data-vim-browser-find", "1");
    style.textContent = `
      ::highlight(vim-search) {
        background-color: rgba(250, 204, 21, 0.55);
        color: #111827;
      }
      ::highlight(vim-search-current) {
        background-color: #fb923c;
        color: #090c12;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function updateFindRing(pulse = false) {
    if (!hud || !hud.findRing) return;
    const { ranges, index } = state.find;
    if (!ranges || index < 0 || index >= ranges.length) {
      hud.findRing.style.display = "none";
      return;
    }
    const r = ranges[index].getBoundingClientRect();
    if (
      r.width < 1 ||
      r.height < 1 ||
      r.bottom <= 0 ||
      r.right <= 0 ||
      r.top >= window.innerHeight ||
      r.left >= window.innerWidth
    ) {
      hud.findRing.style.display = "none";
      return;
    }
    const padX = 4;
    const padY = 2;
    hud.findRing.style.left = `${Math.max(0, r.left - padX)}px`;
    hud.findRing.style.top = `${Math.max(0, r.top - padY)}px`;
    hud.findRing.style.width = `${r.width + padX * 2}px`;
    hud.findRing.style.height = `${r.height + padY * 2}px`;
    hud.findRing.style.display = "block";
    if (pulse) {
      hud.findRing.classList.remove("pulse");
      void hud.findRing.offsetWidth;
      hud.findRing.classList.add("pulse");
    }
  }

  function clearFindHighlights() {
    if (typeof CSS !== "undefined" && CSS.highlights) {
      CSS.highlights.delete("vim-search");
      CSS.highlights.delete("vim-search-current");
    }
    state.find.ranges = [];
    state.find.index = -1;
    updateFindRing(false);
    renderFindIndicator();
  }

  function applyFindHighlights(pulse = false) {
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
    updateFindRing(pulse);
    renderFindIndicator();
  }

  function scrollRangeIntoView(range) {
    if (!range) return;
    const container =
      range.startContainer && range.startContainer.nodeType === 1
        ? range.startContainer
        : range.startContainer && range.startContainer.parentElement;

    // 1. Scroll any nested scrollable containers (dashboard <main>, wide tables, sidebars, modals)
    //    so matches inside overflow:auto/scroll panes are always brought dead-center into view!
    if (container && typeof container.scrollIntoView === "function") {
      try {
        container.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch (_) {
        try {
          container.scrollIntoView(true);
        } catch (_) {}
      }
    }

    // 2. Fine-tune exact Range position inside nested scroll containers (e.g. long text blocks or
    //    wide horizontal cells where the element itself is taller/wider than the viewport).
    let rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    let cur = container ? container.parentElement : null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const cs = window.getComputedStyle(cur);
      const canY =
        (cs.overflowY === "auto" || cs.overflowY === "scroll" || cs.overflowY === "overlay") &&
        cur.scrollHeight > cur.clientHeight + 2;
      const canX =
        (cs.overflowX === "auto" || cs.overflowX === "scroll" || cs.overflowX === "overlay") &&
        cur.scrollWidth > cur.clientWidth + 2;
      if (canY || canX) {
        const cr = cur.getBoundingClientRect();
        if (canY && (rect.top < cr.top + 40 || rect.bottom > cr.bottom - 40)) {
          cur.scrollTop += rect.top - (cr.top + cr.height * 0.4);
          rect = range.getBoundingClientRect();
        }
        if (canX && (rect.left < cr.left + 40 || rect.right > cr.right - 40)) {
          cur.scrollLeft += rect.left - (cr.left + cr.width * 0.35);
          rect = range.getBoundingClientRect();
        }
      }
      cur = cur.parentElement;
    }

    const margin = 80;
    if (rect.top < margin || rect.bottom > window.innerHeight - margin) {
      const targetY = window.scrollY + rect.top - window.innerHeight * 0.35;
      window.scrollTo({ top: Math.max(0, targetY), behavior: "instant" });
    }
    if (rect.left < margin || rect.right > window.innerWidth - margin) {
      const targetX = window.scrollX + rect.left - window.innerWidth * 0.35;
      window.scrollTo({ left: Math.max(0, targetX), behavior: "instant" });
    }
    updateScrollIndicator();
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
    applyFindHighlights(true);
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
    applyFindHighlights(true);
  }

  window.addEventListener(
    "scroll",
    () => {
      if (state.find.ranges.length > 0 && state.find.index >= 0) {
        updateFindRing(false);
      }
    },
    true
  );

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

