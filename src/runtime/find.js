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

