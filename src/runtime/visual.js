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

