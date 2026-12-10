  // =========================================================================
  // Universal Vim Input Engine (INPUT NORMAL / INPUT VISUAL / INPUT V-LINE)
  // Turns every <input>, <textarea>, and contenteditable on every website
  // into a real modal Vim editor:
  //   INSERT --(Esc)--> INPUT NORMAL --(Esc)--> Page NORMAL
  //                     INPUT NORMAL --(v/V)--> INPUT VISUAL / V-LINE
  // =========================================================================

  const vimInput = {
    el: null,
    mode: "normal", // "normal" | "visual" | "vline"
    pos: 0,
    anchor: 0,
    count: "",
    pendingOp: "", // "d" | "c" | "y" | "g" | "r" | "f" | "F" | "t" | "T" | "di" | "da" | "ci" | "ca" | "yi" | "ya" | "vi" | "va"
    lastFind: null, // { type: "f"|"F"|"t"|"T", ch: string }
    register: "",
    registerLinewise: false,
    undoMap: new WeakMap(),
  };

  function isTextControl(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === "TEXTAREA") return !el.disabled && !el.readOnly;
    if (tag === "INPUT") {
      if (el.disabled || el.readOnly) return false;
      const t = (el.type || "text").toLowerCase();
      return (
        t === "text" ||
        t === "search" ||
        t === "url" ||
        t === "tel" ||
        t === "password" ||
        t === "email"
      );
    }
    return false;
  }

  function supportsSelectionRange(el) {
    if (!isTextControl(el)) return false;
    try {
      return typeof el.selectionStart === "number";
    } catch (_) {
      return false;
    }
  }

  function getUndoHistory(el) {
    let h = vimInput.undoMap.get(el);
    if (!h) {
      h = { undo: [], redo: [] };
      vimInput.undoMap.set(el, h);
    }
    return h;
  }

  function pushUndoSnapshot(el) {
    if (!supportsSelectionRange(el)) return;
    const h = getUndoHistory(el);
    const snap = { value: el.value, pos: vimInput.pos };
    const last = h.undo[h.undo.length - 1];
    if (!last || last.value !== snap.value) {
      h.undo.push(snap);
      if (h.undo.length > 80) h.undo.shift();
      h.redo = [];
    }
  }

  function setControlValueNative(el, nextValue, nextPos) {
    try {
      const proto =
        el.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, nextValue);
      else el.value = nextValue;
    } catch (_) {
      el.value = nextValue;
    }
    const clamped = Math.max(0, Math.min(nextValue.length, nextPos));
    vimInput.pos = clamped;
    try {
      el.dispatchEvent(new Event("input", { bubbles: true }));
    } catch (_) {}
  }

  function applyVimBlockCursor(el) {
    if (!supportsSelectionRange(el)) return;
    const len = el.value.length;
    if (vimInput.mode === "normal") {
      const maxPos = len > 0 ? len - 1 : 0;
      const p = Math.max(0, Math.min(maxPos, vimInput.pos));
      vimInput.pos = p;
      try {
        // Highlight 1 char under cursor like a real Vim block cursor.
        el.setSelectionRange(p, len > 0 ? Math.min(len, p + 1) : 0);
      } catch (_) {}
    } else if (vimInput.mode === "visual") {
      const a = Math.max(0, Math.min(len, vimInput.anchor));
      const b = Math.max(0, Math.min(len, vimInput.pos));
      const start = Math.min(a, b);
      const end = Math.min(len, Math.max(a, b) + 1);
      try {
        el.setSelectionRange(start, end, b < a ? "backward" : "forward");
      } catch (_) {}
    } else if (vimInput.mode === "vline") {
      const val = el.value;
      const a = Math.max(0, Math.min(len, vimInput.anchor));
      const b = Math.max(0, Math.min(len, vimInput.pos));
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      const lineStart = lineStartAt(val, lo);
      let lineEnd = lineEndAt(val, hi);
      if (lineEnd < len && val[lineEnd] === "\n") lineEnd++;
      try {
        el.setSelectionRange(lineStart, lineEnd, b < a ? "backward" : "forward");
      } catch (_) {}
    }
  }

  function isWordChar(ch) {
    return /[\w\u00C0-\u024F]/.test(ch);
  }

  function lineStartAt(val, pos) {
    const idx = val.lastIndexOf("\n", Math.max(0, pos - 1));
    return idx === -1 ? 0 : idx + 1;
  }

  function lineEndAt(val, pos) {
    const idx = val.indexOf("\n", pos);
    return idx === -1 ? val.length : idx;
  }

  function firstNonBlankOnLine(val, pos) {
    let i = lineStartAt(val, pos);
    const end = lineEndAt(val, pos);
    while (i < end && (val[i] === " " || val[i] === "\t")) i++;
    return i;
  }

  function moveWordForward(val, pos, bigWord) {
    const len = val.length;
    let i = pos;
    if (i >= len) return len;
    const cls = (c) => (/\s/.test(c) ? 0 : bigWord || isWordChar(c) ? 1 : 2);
    const startCls = cls(val[i]);
    if (startCls !== 0) {
      while (i < len && cls(val[i]) === startCls) i++;
    }
    while (i < len && cls(val[i]) === 0) i++;
    return i;
  }

  function moveWordEnd(val, pos, bigWord) {
    const len = val.length;
    if (len === 0) return 0;
    let i = Math.min(len - 1, pos + 1);
    const cls = (c) => (/\s/.test(c) ? 0 : bigWord || isWordChar(c) ? 1 : 2);
    while (i < len && cls(val[i]) === 0) i++;
    if (i >= len) return len - 1;
    const c0 = cls(val[i]);
    while (i + 1 < len && cls(val[i + 1]) === c0) i++;
    return i;
  }

  function moveWordBackward(val, pos, bigWord) {
    if (pos <= 0) return 0;
    let i = pos - 1;
    const cls = (c) => (/\s/.test(c) ? 0 : bigWord || isWordChar(c) ? 1 : 2);
    while (i > 0 && cls(val[i]) === 0) i--;
    const c0 = cls(val[i]);
    while (i > 0 && cls(val[i - 1]) === c0) i--;
    return i;
  }

  function moveVertical(val, pos, dir) {
    const curStart = lineStartAt(val, pos);
    const col = pos - curStart;
    if (dir < 0) {
      if (curStart === 0) return pos;
      const prevEnd = curStart - 1;
      const prevStart = lineStartAt(val, prevEnd);
      const prevLen = prevEnd - prevStart;
      return prevStart + Math.min(col, Math.max(0, prevLen - 1));
    } else {
      const curEnd = lineEndAt(val, pos);
      if (curEnd >= val.length) return pos;
      const nextStart = curEnd + 1;
      const nextEnd = lineEndAt(val, nextStart);
      const nextLen = nextEnd - nextStart;
      return nextStart + Math.min(col, Math.max(0, nextLen - 1));
    }
  }

  function findCharOnLine(val, pos, type, ch) {
    const start = lineStartAt(val, pos);
    const end = lineEndAt(val, pos);
    if (type === "f" || type === "t") {
      for (let i = pos + 1; i < end; i++) {
        if (val[i] === ch) return type === "t" ? i - 1 : i;
      }
    } else {
      for (let i = pos - 1; i >= start; i--) {
        if (val[i] === ch) return type === "T" ? i + 1 : i;
      }
    }
    return -1;
  }

  function computeTextObjectRange(val, pos, around, obj) {
    const len = val.length;
    if (len === 0) return null;
    const p = Math.max(0, Math.min(len - 1, pos));
    if (obj === "w") {
      let s = p;
      let e = p;
      const w = isWordChar(val[p]);
      if (w) {
        while (s > 0 && isWordChar(val[s - 1])) s--;
        while (e + 1 < len && isWordChar(val[e + 1])) e++;
      } else if (/\s/.test(val[p])) {
        while (s > 0 && /\s/.test(val[s - 1])) s--;
        while (e + 1 < len && /\s/.test(val[e + 1])) e++;
      }
      e += 1;
      if (around) {
        if (e < len && val[e] === " ") {
          while (e < len && val[e] === " ") e++;
        } else if (s > 0 && val[s - 1] === " ") {
          while (s > 0 && val[s - 1] === " ") s--;
        }
      }
      return [s, e];
    }
    const pairs = {
      '"': ['"', '"'],
      "'": ["'", "'"],
      "`": ["`", "`"],
      "(": ["(", ")"],
      ")": ["(", ")"],
      "[": ["[", "]"],
      "]": ["[", "]"],
      "{": ["{", "}"],
      "}": ["{", "}"],
    };
    const pair = pairs[obj];
    if (!pair) return null;
    const [open, close] = pair;
    if (open === close) {
      const lStart = lineStartAt(val, p);
      const lEnd = lineEndAt(val, p);
      let left = val.lastIndexOf(open, p);
      if (left < lStart) left = val.indexOf(open, p);
      if (left === -1 || left >= lEnd) return null;
      const right = val.indexOf(close, left + 1);
      if (right === -1 || right >= lEnd) return null;
      return around ? [left, right + 1] : [left + 1, right];
    } else {
      let left = -1;
      let depth = 0;
      for (let i = p; i >= 0; i--) {
        if (val[i] === close && i !== p) depth++;
        else if (val[i] === open) {
          if (depth === 0) {
            left = i;
            break;
          }
          depth--;
        }
      }
      if (left === -1) return null;
      let right = -1;
      depth = 0;
      for (let i = left + 1; i < len; i++) {
        if (val[i] === open) depth++;
        else if (val[i] === close) {
          if (depth === 0) {
            right = i;
            break;
          }
          depth--;
        }
      }
      if (right === -1) return null;
      return around ? [left, right + 1] : [left + 1, right];
    }
  }

  function enterInputNormal(el) {
    vimInput.el = el;
    vimInput.mode = "normal";
    vimInput.count = "";
    vimInput.pendingOp = "";
    if (supportsSelectionRange(el)) {
      const len = el.value.length;
      const cur = typeof el.selectionStart === "number" ? el.selectionStart : len;
      vimInput.pos = len > 0 ? Math.max(0, Math.min(len - 1, cur > 0 ? cur - 1 : 0)) : 0;
      pushUndoSnapshot(el);
      applyVimBlockCursor(el);
    }
    setMode(MODES.INPUT_NORMAL);
  }

  function enterInputInsertAt(el, pos) {
    vimInput.el = el;
    vimInput.mode = "normal";
    vimInput.count = "";
    vimInput.pendingOp = "";
    state.allowInsert = true;
    if (supportsSelectionRange(el)) {
      const clamped = Math.max(0, Math.min(el.value.length, pos));
      vimInput.pos = clamped;
      try {
        el.setSelectionRange(clamped, clamped);
      } catch (_) {}
    }
    setMode(MODES.INSERT);
  }

  function exitInputToPageNormal(el) {
    vimInput.el = null;
    vimInput.mode = "normal";
    vimInput.count = "";
    vimInput.pendingOp = "";
    state.allowInsert = false;
    if (el && typeof el.blur === "function") {
      try {
        el.blur();
      } catch (_) {}
    }
    setMode(MODES.NORMAL);
  }

  function applyRangeOp(el, op, start, end, linewise = false) {
    const val = el.value;
    const s = Math.max(0, Math.min(val.length, start));
    const e = Math.max(s, Math.min(val.length, end));
    const chunk = val.slice(s, e);
    vimInput.register = chunk;
    vimInput.registerLinewise = linewise;
    if (chunk) {
      ipcSend({ type: "copy_text", text: chunk });
    }
    if (op === "y") {
      vimInput.mode = "normal";
      vimInput.pos = s;
      setMode(MODES.INPUT_NORMAL);
      applyVimBlockCursor(el);
      showToast(`Yanked ${chunk.length} char${chunk.length === 1 ? "" : "s"}`);
      return;
    }
    pushUndoSnapshot(el);
    const next = val.slice(0, s) + val.slice(e);
    setControlValueNative(el, next, s);
    if (op === "c") {
      enterInputInsertAt(el, s);
    } else {
      vimInput.mode = "normal";
      setMode(MODES.INPUT_NORMAL);
      applyVimBlockCursor(el);
    }
  }

  function handleContentEditableVimKey(e, el) {
    const key = e.key;
    if (e.metaKey) return false;
    if (e.ctrlKey && key === "r") {
      e.preventDefault();
      e.stopImmediatePropagation();
      try {
        document.execCommand("redo");
      } catch (_) {}
      return true;
    }
    if (e.ctrlKey && key !== "[") return false;

    const sel = window.getSelection();
    const isVis = vimInput.mode === "visual" || vimInput.mode === "vline";
    const alter = isVis ? "extend" : "move";

    if (key === "Escape" || (e.ctrlKey && key === "[")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      vimInput.pendingOp = "";
      vimInput.count = "";
      if (isVis) {
        vimInput.mode = "normal";
        if (sel && sel.rangeCount > 0) sel.collapseToEnd();
        setMode(MODES.INPUT_NORMAL);
      } else {
        exitInputToPageNormal(el);
      }
      return true;
    }

    if (key === "Tab") {
      exitInputToPageNormal(el);
      return false;
    }

    e.preventDefault();
    e.stopImmediatePropagation();

    const op = vimInput.pendingOp;
    const mod = (dir, gran) => {
      try {
        sel && sel.modify && sel.modify(alter, dir, gran);
      } catch (_) {}
    };

    if (op === "d" || op === "c" || op === "y") {
      vimInput.pendingOp = "";
      if (sel && sel.modify) {
        if (key === "w" || key === "e") sel.modify("extend", "forward", "word");
        else if (key === "b") sel.modify("extend", "backward", "word");
        else if (key === "$") sel.modify("extend", "forward", "lineboundary");
        else if (key === "0" || key === "^") sel.modify("extend", "backward", "lineboundary");
        else if (key === op) {
          sel.modify("move", "backward", "lineboundary");
          sel.modify("extend", "forward", "lineboundary");
        }
        const txt = String(sel.toString() || "");
        if (txt) {
          vimInput.register = txt;
          ipcSend({ type: "copy_text", text: txt });
        }
        if (op === "d" || op === "c") {
          try {
            document.execCommand("delete");
          } catch (_) {}
        } else {
          sel.collapseToStart();
        }
        if (op === "c") enterInputInsertAt(el, 0);
      }
      return true;
    }

    switch (key) {
      case "h":
      case "ArrowLeft":
        mod("backward", "character");
        break;
      case "l":
      case "ArrowRight":
        mod("forward", "character");
        break;
      case "j":
      case "ArrowDown":
        mod("forward", "line");
        break;
      case "k":
      case "ArrowUp":
        mod("backward", "line");
        break;
      case "w":
      case "W":
      case "e":
        mod("forward", "word");
        break;
      case "b":
      case "B":
        mod("backward", "word");
        break;
      case "0":
      case "^":
        mod("backward", "lineboundary");
        break;
      case "$":
        mod("forward", "lineboundary");
        break;
      case "G":
        mod("forward", "documentboundary");
        break;
      case "g":
        if (vimInput.pendingOp === "g") {
          vimInput.pendingOp = "";
          mod("backward", "documentboundary");
        } else {
          vimInput.pendingOp = "g";
        }
        break;
      case "v":
        vimInput.mode = isVis ? "normal" : "visual";
        if (!isVis) setMode(MODES.INPUT_VISUAL);
        else {
          if (sel) sel.collapseToEnd();
          setMode(MODES.INPUT_NORMAL);
        }
        break;
      case "V":
        vimInput.mode = "vline";
        if (sel && sel.modify) {
          sel.modify("move", "backward", "lineboundary");
          sel.modify("extend", "forward", "lineboundary");
        }
        setMode(MODES.INPUT_VLINE);
        break;
      case "i":
        enterInputInsertAt(el, 0);
        break;
      case "a":
        mod("forward", "character");
        enterInputInsertAt(el, 0);
        break;
      case "I":
        mod("backward", "lineboundary");
        enterInputInsertAt(el, 0);
        break;
      case "A":
        mod("forward", "lineboundary");
        enterInputInsertAt(el, 0);
        break;
      case "x":
        if (!isVis && sel && sel.modify) sel.modify("extend", "forward", "character");
        try {
          document.execCommand("delete");
        } catch (_) {}
        if (isVis) {
          vimInput.mode = "normal";
          setMode(MODES.INPUT_NORMAL);
        }
        break;
      case "X":
        if (sel && sel.modify) sel.modify("extend", "backward", "character");
        try {
          document.execCommand("delete");
        } catch (_) {}
        break;
      case "d":
      case "c":
      case "y":
        if (isVis) {
          const txt = sel ? String(sel.toString() || "") : "";
          if (txt) {
            vimInput.register = txt;
            ipcSend({ type: "copy_text", text: txt });
          }
          if (key === "d" || key === "c") {
            try {
              document.execCommand("delete");
            } catch (_) {}
          } else if (sel) {
            sel.collapseToStart();
          }
          vimInput.mode = "normal";
          if (key === "c") enterInputInsertAt(el, 0);
          else setMode(MODES.INPUT_NORMAL);
        } else {
          vimInput.pendingOp = key;
        }
        break;
      case "D":
      case "C":
        if (sel && sel.modify) {
          sel.modify("extend", "forward", "lineboundary");
          const txt = String(sel.toString() || "");
          if (txt) {
            vimInput.register = txt;
            ipcSend({ type: "copy_text", text: txt });
          }
          try {
            document.execCommand("delete");
          } catch (_) {}
          if (key === "C") enterInputInsertAt(el, 0);
        }
        break;
      case "p":
      case "P":
        if (vimInput.register) {
          try {
            document.execCommand("insertText", false, vimInput.register);
          } catch (_) {}
        }
        break;
      case "u":
        try {
          document.execCommand("undo");
        } catch (_) {}
        break;
    }
    return true;
  }

  function handleVimInputKey(e, el) {
    if (!el) return false;
    if (!supportsSelectionRange(el)) {
      return handleContentEditableVimKey(e, el);
    }

    const key = e.key;
    // Allow Cmd shortcuts (Cmd+C/V/A/Enter/L/T/W etc.) to pass through naturally.
    if (e.metaKey) return false;
    // Allow Ctrl+Enter (submit form/chat) and Tab (next form field).
    if (e.ctrlKey && key === "Enter") return false;
    if (key === "Tab") {
      exitInputToPageNormal(el);
      return false;
    }
    if (key === "Shift" || key === "Control" || key === "Alt" || key === "Meta") {
      return true;
    }

    // Escape / Ctrl+[
    if (key === "Escape" || (e.ctrlKey && key === "[")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (vimInput.pendingOp || vimInput.count) {
        vimInput.pendingOp = "";
        vimInput.count = "";
        renderHud();
        return true;
      }
      if (vimInput.mode === "visual" || vimInput.mode === "vline") {
        vimInput.mode = "normal";
        setMode(MODES.INPUT_NORMAL);
        applyVimBlockCursor(el);
        return true;
      }
      // 2nd Escape exits INPUT NORMAL -> Page NORMAL!
      exitInputToPageNormal(el);
      return true;
    }

    // Ctrl+R -> Redo
    if (e.ctrlKey && key.toLowerCase() === "r") {
      e.preventDefault();
      e.stopImmediatePropagation();
      const h = getUndoHistory(el);
      if (h.redo.length > 0) {
        h.undo.push({ value: el.value, pos: vimInput.pos });
        const snap = h.redo.pop();
        setControlValueNative(el, snap.value, snap.pos);
        applyVimBlockCursor(el);
      }
      return true;
    }
    if (e.ctrlKey) return false;

    e.preventDefault();
    e.stopImmediatePropagation();

    const val = el.value;
    const len = val.length;
    const isVis = vimInput.mode === "visual" || vimInput.mode === "vline";

    // Handle single-char pending commands: r<c>, f<c>, F<c>, t<c>, T<c>
    if (vimInput.pendingOp === "r") {
      vimInput.pendingOp = "";
      vimInput.count = "";
      if (key.length === 1 && len > 0) {
        pushUndoSnapshot(el);
        const p = Math.max(0, Math.min(len - 1, vimInput.pos));
        setControlValueNative(el, val.slice(0, p) + key + val.slice(p + 1), p);
        applyVimBlockCursor(el);
      }
      return true;
    }

    if (
      vimInput.pendingOp === "f" ||
      vimInput.pendingOp === "F" ||
      vimInput.pendingOp === "t" ||
      vimInput.pendingOp === "T"
    ) {
      const ftype = vimInput.pendingOp;
      vimInput.pendingOp = "";
      vimInput.count = "";
      if (key.length === 1) {
        vimInput.lastFind = { type: ftype, ch: key };
        const found = findCharOnLine(val, vimInput.pos, ftype, key);
        if (found !== -1) {
          vimInput.pos = found;
          applyVimBlockCursor(el);
        }
      }
      return true;
    }

    // Handle text-object second char: di", ciw, yi(, viw, etc.
    if (vimInput.pendingOp.length === 2 && (vimInput.pendingOp[1] === "i" || vimInput.pendingOp[1] === "a")) {
      const op = vimInput.pendingOp[0];
      const around = vimInput.pendingOp[1] === "a";
      vimInput.pendingOp = "";
      vimInput.count = "";
      const range = computeTextObjectRange(val, vimInput.pos, around, key);
      if (range) {
        if (op === "v") {
          vimInput.mode = "visual";
          vimInput.anchor = range[0];
          vimInput.pos = Math.max(range[0], range[1] - 1);
          setMode(MODES.INPUT_VISUAL);
          applyVimBlockCursor(el);
        } else {
          applyRangeOp(el, op, range[0], range[1], false);
        }
      }
      return true;
    }

    // Numeric count prefix (1-9, or 0 if count already started)
    if (/^[1-9]$/.test(key) || (key === "0" && vimInput.count.length > 0)) {
      if (vimInput.count.length < 3) vimInput.count += key;
      return true;
    }

    const count = Math.max(1, parseInt(vimInput.count || "1", 10) || 1);

    // Handle pending operator d / c / y
    if (vimInput.pendingOp === "d" || vimInput.pendingOp === "c" || vimInput.pendingOp === "y") {
      const op = vimInput.pendingOp;
      if (key === "i" || key === "a") {
        vimInput.pendingOp = op + key;
        return true;
      }
      vimInput.pendingOp = "";
      vimInput.count = "";
      if (key === op) {
        // dd / cc / yy -> whole line
        const lStart = lineStartAt(val, vimInput.pos);
        let lEnd = lineEndAt(val, vimInput.pos);
        if (op === "d" && lEnd < len && val[lEnd] === "\n") lEnd++;
        else if (op === "d" && lStart > 0 && lEnd === len) {
          applyRangeOp(el, op, lStart - 1, lEnd, true);
          return true;
        }
        applyRangeOp(el, op, lStart, lEnd, true);
        return true;
      }
      let target = vimInput.pos;
      let inclusive = false;
      for (let i = 0; i < count; i++) {
        if (key === "w") target = moveWordForward(val, target, false);
        else if (key === "W") target = moveWordForward(val, target, true);
        else if (key === "e") {
          target = moveWordEnd(val, target, false);
          inclusive = true;
        } else if (key === "E") {
          target = moveWordEnd(val, target, true);
          inclusive = true;
        } else if (key === "b") target = moveWordBackward(val, target, false);
        else if (key === "B") target = moveWordBackward(val, target, true);
        else if (key === "$") target = lineEndAt(val, target);
        else if (key === "0") target = lineStartAt(val, target);
        else if (key === "^") target = firstNonBlankOnLine(val, target);
        else if (key === "l") target = Math.min(len, target + 1);
        else if (key === "h") target = Math.max(0, target - 1);
        else if (key === "G") target = len;
        else return true;
      }
      const s = Math.min(vimInput.pos, target);
      const ePos = Math.max(vimInput.pos, target) + (inclusive ? 1 : 0);
      applyRangeOp(el, op, s, ePos, false);
      return true;
    }

    // Handle `gg`
    if (vimInput.pendingOp === "g") {
      vimInput.pendingOp = "";
      vimInput.count = "";
      if (key === "g") {
        vimInput.pos = 0;
        applyVimBlockCursor(el);
      }
      return true;
    }

    // In Visual mode, `i` / `a` starts text-object selection (viw, vi", etc.)
    if (isVis && (key === "i" || key === "a")) {
      vimInput.pendingOp = "v" + key;
      vimInput.count = "";
      return true;
    }

    vimInput.count = "";

    // Helper for applying a motion `count` times
    const moveTo = (fn) => {
      let p = vimInput.pos;
      for (let i = 0; i < count; i++) p = fn(p);
      vimInput.pos = Math.max(0, Math.min(len > 0 ? len - 1 : 0, p));
      applyVimBlockCursor(el);
    };

    switch (key) {
      // Motions
      case "h":
      case "ArrowLeft":
        moveTo((p) => p - 1);
        break;
      case "l":
      case "ArrowRight":
        moveTo((p) => p + 1);
        break;
      case "j":
      case "ArrowDown":
        moveTo((p) => moveVertical(val, p, 1));
        break;
      case "k":
      case "ArrowUp":
        moveTo((p) => moveVertical(val, p, -1));
        break;
      case "w":
        moveTo((p) => moveWordForward(val, p, false));
        break;
      case "W":
        moveTo((p) => moveWordForward(val, p, true));
        break;
      case "e":
        moveTo((p) => moveWordEnd(val, p, false));
        break;
      case "E":
        moveTo((p) => moveWordEnd(val, p, true));
        break;
      case "b":
        moveTo((p) => moveWordBackward(val, p, false));
        break;
      case "B":
        moveTo((p) => moveWordBackward(val, p, true));
        break;
      case "0":
        vimInput.pos = lineStartAt(val, vimInput.pos);
        applyVimBlockCursor(el);
        break;
      case "^":
        vimInput.pos = firstNonBlankOnLine(val, vimInput.pos);
        applyVimBlockCursor(el);
        break;
      case "$": {
        const end = lineEndAt(val, vimInput.pos);
        vimInput.pos = end > lineStartAt(val, vimInput.pos) ? end - 1 : end;
        applyVimBlockCursor(el);
        break;
      }
      case "g":
        vimInput.pendingOp = "g";
        break;
      case "G":
        vimInput.pos = len > 0 ? len - 1 : 0;
        applyVimBlockCursor(el);
        break;
      case "f":
      case "F":
      case "t":
      case "T":
      case "r":
        vimInput.pendingOp = key;
        break;
      case ";":
      case ",":
        if (vimInput.lastFind) {
          const rev = { f: "F", F: "f", t: "T", T: "t" };
          const ft = key === "," ? rev[vimInput.lastFind.type] : vimInput.lastFind.type;
          const found = findCharOnLine(val, vimInput.pos, ft, vimInput.lastFind.ch);
          if (found !== -1) {
            vimInput.pos = found;
            applyVimBlockCursor(el);
          }
        }
        break;

      // Visual modes
      case "v":
        if (vimInput.mode === "visual") {
          vimInput.mode = "normal";
          setMode(MODES.INPUT_NORMAL);
        } else {
          vimInput.mode = "visual";
          vimInput.anchor = vimInput.pos;
          setMode(MODES.INPUT_VISUAL);
        }
        applyVimBlockCursor(el);
        break;
      case "V":
        if (vimInput.mode === "vline") {
          vimInput.mode = "normal";
          setMode(MODES.INPUT_NORMAL);
        } else {
          vimInput.mode = "vline";
          vimInput.anchor = vimInput.pos;
          setMode(MODES.INPUT_VLINE);
        }
        applyVimBlockCursor(el);
        break;

      // Enter Insert mode
      case "i":
        enterInputInsertAt(el, vimInput.pos);
        break;
      case "a":
        enterInputInsertAt(el, len > 0 ? Math.min(len, vimInput.pos + 1) : 0);
        break;
      case "I":
        enterInputInsertAt(el, firstNonBlankOnLine(val, vimInput.pos));
        break;
      case "A":
        enterInputInsertAt(el, lineEndAt(val, vimInput.pos));
        break;
      case "o":
        if (el.tagName === "TEXTAREA") {
          pushUndoSnapshot(el);
          const end = lineEndAt(val, vimInput.pos);
          setControlValueNative(el, val.slice(0, end) + "\n" + val.slice(end), end + 1);
          enterInputInsertAt(el, end + 1);
        } else {
          enterInputInsertAt(el, lineEndAt(val, vimInput.pos));
        }
        break;
      case "O":
        if (el.tagName === "TEXTAREA") {
          pushUndoSnapshot(el);
          const start = lineStartAt(val, vimInput.pos);
          setControlValueNative(el, val.slice(0, start) + "\n" + val.slice(start), start);
          enterInputInsertAt(el, start);
        } else {
          enterInputInsertAt(el, lineStartAt(val, vimInput.pos));
        }
        break;

      // Edits & Operators
      case "x":
        if (isVis) {
          const s = el.selectionStart;
          const ePos = el.selectionEnd;
          applyRangeOp(el, "d", s, ePos, vimInput.mode === "vline");
        } else if (len > 0) {
          applyRangeOp(el, "d", vimInput.pos, Math.min(len, vimInput.pos + count), false);
        }
        break;
      case "X":
        if (vimInput.pos > 0) {
          const s = Math.max(0, vimInput.pos - count);
          applyRangeOp(el, "d", s, vimInput.pos, false);
        }
        break;
      case "s":
        if (isVis) {
          applyRangeOp(el, "c", el.selectionStart, el.selectionEnd, false);
        } else if (len > 0) {
          applyRangeOp(el, "c", vimInput.pos, Math.min(len, vimInput.pos + count), false);
        } else {
          enterInputInsertAt(el, 0);
        }
        break;
      case "S": {
        const s = lineStartAt(val, vimInput.pos);
        const ePos = lineEndAt(val, vimInput.pos);
        applyRangeOp(el, "c", s, ePos, true);
        break;
      }
      case "D":
        applyRangeOp(el, "d", vimInput.pos, lineEndAt(val, vimInput.pos), false);
        break;
      case "C":
        applyRangeOp(el, "c", vimInput.pos, lineEndAt(val, vimInput.pos), false);
        break;
      case "d":
      case "c":
      case "y":
        if (isVis) {
          applyRangeOp(el, key, el.selectionStart, el.selectionEnd, vimInput.mode === "vline");
        } else {
          vimInput.pendingOp = key;
        }
        break;
      case "~": {
        if (len === 0) break;
        pushUndoSnapshot(el);
        const s = isVis ? el.selectionStart : vimInput.pos;
        const ePos = isVis ? el.selectionEnd : Math.min(len, vimInput.pos + count);
        const toggled = val
          .slice(s, ePos)
          .split("")
          .map((ch) => (ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase()))
          .join("");
        setControlValueNative(el, val.slice(0, s) + toggled + val.slice(ePos), isVis ? s : Math.min(len - 1, ePos));
        vimInput.mode = "normal";
        setMode(MODES.INPUT_NORMAL);
        applyVimBlockCursor(el);
        break;
      }
      case "p":
      case "P":
        if (vimInput.register) {
          pushUndoSnapshot(el);
          const at =
            key === "p"
              ? len > 0
                ? Math.min(len, vimInput.pos + 1)
                : 0
              : vimInput.pos;
          const next = val.slice(0, at) + vimInput.register + val.slice(at);
          setControlValueNative(el, next, Math.max(0, at + vimInput.register.length - 1));
          applyVimBlockCursor(el);
        }
        break;
      case "u": {
        const h = getUndoHistory(el);
        if (h.undo.length > 0) {
          const curVal = el.value;
          let snap = h.undo.pop();
          if (snap.value === curVal && h.undo.length > 0) {
            snap = h.undo.pop();
          }
          h.redo.push({ value: curVal, pos: vimInput.pos });
          setControlValueNative(el, snap.value, snap.pos);
          applyVimBlockCursor(el);
        }
        break;
      }
    }
    return true;
  }
