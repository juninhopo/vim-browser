  // -------------------- BOOKMARKS, QUICKMARKS & HISTORY PICKER (PHASE 5) --------------------

  function normalizeFolderPath(folder) {
    return (folder || "")
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function buildFolderView(items, folderPath) {
    const quickmarks = [];
    const childFolderCounts = new Map();
    const directBookmarks = [];

    for (const item of items) {
      if (item.kind === "quickmark") {
        if (folderPath.length === 0) quickmarks.push(item);
        continue;
      }
      if (item.kind !== "bookmark") continue;

      const parts = normalizeFolderPath(item.folder);
      // Check if item lives under current folderPath.
      let matchesPrefix = parts.length >= folderPath.length;
      for (let i = 0; i < folderPath.length && matchesPrefix; i++) {
        if (parts[i] !== folderPath[i]) matchesPrefix = false;
      }
      if (!matchesPrefix) continue;

      if (parts.length === folderPath.length) {
        directBookmarks.push(item);
      } else {
        const subName = parts[folderPath.length];
        childFolderCounts.set(subName, (childFolderCounts.get(subName) || 0) + 1);
      }
    }

    const folderItems = Array.from(childFolderCounts.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, count]) => ({
        kind: "folder",
        name,
        count,
        title: name,
        url: `${count} item${count === 1 ? "" : "s"}`,
      }));

    return [...quickmarks, ...folderItems, ...directBookmarks];
  }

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

    const sameKind = state.picker && state.picker.kind === kind;
    const prevPath = sameKind ? state.picker.folderPath : [];
    const prevQuery = sameKind ? state.picker.query : "";
    const prevCursor = sameKind ? state.picker.cursor : 0;

    state.picker = {
      kind,
      items,
      visible: [],
      folderPath: prevPath,
      query: prevQuery,
      searchScope: sameKind ? state.picker.searchScope : "dir", // "dir" | "all"
      searching: false,
      cursor: prevCursor,
      pendingKey: "",
      pendingTimer: null,
    };

    hud.pickerInput.value = prevQuery;
    hud.pickerInput.placeholder =
      kind === "bookmarks"
        ? "/ filter this folder · S search all bookmarks..."
        : "/ fuzzy search history...";
    hud.pickerWrap.style.display = "flex";
    setMode(MODES.PICKER);

    try {
      if (typeof hud.host.showPopover === "function") {
        if (hud.host.matches(":popover-open")) hud.host.hidePopover();
        hud.host.showPopover();
      }
    } catch (_) {}

    // Never auto-focus search input: start directly in Vim browse mode (h/j/k/l).
    hud.pickerInput.blur();
    refreshPickerVisible();
  }

  function closeLibraryPicker() {
    if (!hud) return;
    if (state.picker && state.picker.pendingTimer) {
      clearTimeout(state.picker.pendingTimer);
    }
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

  function collectAllFolders(items) {
    const map = new Map(); // joined path -> { parts, name, count }
    for (const item of items) {
      if (item.kind !== "bookmark") continue;
      const parts = normalizeFolderPath(item.folder);
      for (let i = 0; i < parts.length; i++) {
        const subParts = parts.slice(0, i + 1);
        const key = subParts.join("/");
        const existing = map.get(key);
        if (existing) {
          existing.count++;
        } else {
          map.set(key, {
            parts: subParts,
            name: parts[i],
            parent: subParts.slice(0, -1).join("/"),
            count: 1,
          });
        }
      }
    }
    return Array.from(map.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => ({
        kind: "folder",
        name: f.name,
        fullPath: f.parts,
        folder: f.parent,
        count: f.count,
        title: f.name,
        url: `${f.parts.join(" / ")} · ${f.count} item${f.count === 1 ? "" : "s"}`,
      }));
  }

  function refreshPickerVisible() {
    if (!state.picker) return;
    const q = (state.picker.query || "").trim();
    state.picker.usedFallback = false;

    if (q) {
      const scorePool = (pool, includeFolder) => {
        const out = [];
        for (const item of pool) {
          const hay = includeFolder
            ? `${item.badge || ""} ${item.folder || ""} ${item.title || ""} ${item.url || ""}`
            : `${item.badge || ""} ${item.title || ""} ${item.url || ""}`;
          const score = fuzzyScore(hay, q);
          if (score >= 0) out.push({ item, score });
        }
        // Always prioritize matching folders (`▸ DIR`) above individual bookmarks.
        out.sort((a, b) => {
          const aDir = a.item.kind === "folder" ? 1 : 0;
          const bDir = b.item.kind === "folder" ? 1 : 0;
          if (aDir !== bDir) return bDir - aDir;
          return b.score - a.score;
        });
        return out.map((s) => s.item);
      };

      const globalPool = () =>
        state.picker.kind === "bookmarks"
          ? [...collectAllFolders(state.picker.items), ...state.picker.items]
          : state.picker.items;

      if (state.picker.kind === "bookmarks" && state.picker.searchScope === "dir") {
        const localPool = buildFolderView(state.picker.items, state.picker.folderPath);
        const localHits = scorePool(localPool, false);
        if (localHits.length > 0) {
          state.picker.visible = localHits;
        } else {
          state.picker.visible = scorePool(globalPool(), true);
          state.picker.usedFallback = true;
        }
      } else {
        state.picker.visible = scorePool(globalPool(), true);
      }
    } else if (state.picker.kind === "bookmarks") {
      state.picker.visible = buildFolderView(state.picker.items, state.picker.folderPath);
    } else {
      state.picker.visible = state.picker.items;
    }

    if (state.picker.cursor >= state.picker.visible.length) {
      state.picker.cursor = Math.max(0, state.picker.visible.length - 1);
    }
    renderPicker();
  }

  function activatePickedItem(newTab) {
    if (!state.picker) return;
    const item = state.picker.visible[state.picker.cursor];
    if (!item) return;

    if (item.kind === "folder") {
      state.picker.folderPath = item.fullPath
        ? item.fullPath.slice()
        : [...state.picker.folderPath, item.name];
      state.picker.query = "";
      state.picker.searchScope = "dir";
      hud.pickerInput.value = "";
      state.picker.cursor = 0;
      refreshPickerVisible();
      return;
    }

    closeLibraryPicker();
    if (newTab) {
      ipcSend({ type: "new_tab", url: item.url, open_cmd: false });
    } else {
      ipcSend({ type: "navigate", url: item.url });
    }
  }

  function goUpPickerFolder() {
    if (!state.picker || state.picker.kind !== "bookmarks" || state.picker.query.trim()) {
      return false;
    }
    if (state.picker.folderPath.length === 0) return false;
    const popped = state.picker.folderPath[state.picker.folderPath.length - 1];
    state.picker.folderPath = state.picker.folderPath.slice(0, -1);
    refreshPickerVisible();
    const idx = state.picker.visible.findIndex((it) => it.kind === "folder" && it.name === popped);
    if (idx !== -1) {
      state.picker.cursor = idx;
      renderPicker();
    }
    return true;
  }

  function deletePickedItem() {
    if (!state.picker) return;
    const item = state.picker.visible[state.picker.cursor];
    if (!item || item.kind === "folder") return;
    if (item.kind === "quickmark") {
      ipcSend({ type: "remove_quickmark", key: item.key });
    } else if (item.kind === "bookmark") {
      ipcSend({ type: "remove_bookmark", url: item.url });
    } else if (item.kind === "history") {
      ipcSend({ type: "remove_history", url: item.url });
    }
  }

  function handlePickerKey(e) {
    if (!state.picker) return;
    if (state.picker.searching) return;

    if (e.metaKey || e.altKey) return;
    if (e.ctrlKey) {
      if (e.key === "d" || e.key === "D") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (state.picker.visible.length > 0) {
          state.picker.cursor = Math.min(state.picker.visible.length - 1, state.picker.cursor + 8);
          renderPicker();
        }
        return;
      }
      if (e.key === "u" || e.key === "U") {
        e.preventDefault();
        e.stopImmediatePropagation();
        state.picker.cursor = Math.max(0, state.picker.cursor - 8);
        renderPicker();
        return;
      }
      if (e.key === "[") {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeLibraryPicker();
        return;
      }
      return;
    }

    const key = e.key;
    if (key === "Shift" || key === "Control") return;
    e.preventDefault();
    e.stopImmediatePropagation();

    const clearPending = () => {
      state.picker.pendingKey = "";
      if (state.picker.pendingTimer) {
        clearTimeout(state.picker.pendingTimer);
        state.picker.pendingTimer = null;
      }
    };

    if (state.picker.pendingKey) {
      const seq = state.picker.pendingKey + key;
      clearPending();
      if (seq === "gg") {
        state.picker.cursor = 0;
        renderPicker();
      } else if (seq === "dd") {
        deletePickedItem();
      }
      return;
    }

    if (key === "g" || key === "d") {
      state.picker.pendingKey = key;
      state.picker.pendingTimer = setTimeout(clearPending, 800);
      return;
    }

    switch (key) {
      case "j":
      case "ArrowDown":
        if (state.picker.visible.length > 0) {
          state.picker.cursor = (state.picker.cursor + 1) % state.picker.visible.length;
          renderPicker();
        }
        break;
      case "k":
      case "ArrowUp":
        if (state.picker.visible.length > 0) {
          state.picker.cursor =
            (state.picker.cursor - 1 + state.picker.visible.length) % state.picker.visible.length;
          renderPicker();
        }
        break;
      case "G":
        if (state.picker.visible.length > 0) {
          state.picker.cursor = state.picker.visible.length - 1;
          renderPicker();
        }
        break;
      case "l":
      case "ArrowRight":
      case "Enter":
        activatePickedItem(e.shiftKey);
        break;
      case "o":
        activatePickedItem(true);
        break;
      case "h":
      case "ArrowLeft":
      case "Backspace":
        goUpPickerFolder();
        break;
      case "/":
        state.picker.searchScope = "dir";
        state.picker.searching = true;
        hud.pickerInput.focus();
        hud.pickerInput.select();
        refreshPickerVisible();
        break;
      case "S":
      case "?":
        state.picker.searchScope = "all";
        state.picker.searching = true;
        hud.pickerInput.focus();
        hud.pickerInput.select();
        refreshPickerVisible();
        break;
      case "Escape":
        if (state.picker.query) {
          state.picker.query = "";
          state.picker.searchScope = "dir";
          hud.pickerInput.value = "";
          state.picker.cursor = 0;
          refreshPickerVisible();
        } else if (!goUpPickerFolder()) {
          closeLibraryPicker();
        }
        break;
      case "q":
        closeLibraryPicker();
        break;
    }
  }

  function renderPicker() {
    if (!hud || !state.picker) return;
    const list = state.picker.visible;
    const isSearch = Boolean(state.picker.query.trim());

    if (state.picker.kind === "bookmarks") {
      const pathLabel =
        state.picker.folderPath.length > 0
          ? `BOOKMARKS / ${state.picker.folderPath.join(" / ")}`
          : "BOOKMARKS & QUICKMARKS";
      if (isSearch && (state.picker.searchScope === "all" || state.picker.usedFallback)) {
        hud.pickerTitle.textContent = "BOOKMARKS — GLOBAL SEARCH";
      } else if (isSearch) {
        hud.pickerTitle.textContent = `${pathLabel} (filtered)`;
      } else {
        hud.pickerTitle.textContent = pathLabel;
      }
      hud.pickerPrefix.textContent =
        state.picker.searchScope === "all" || state.picker.usedFallback ? "ALL /" : "/";
    } else {
      hud.pickerTitle.textContent = isSearch ? "HISTORY — SEARCH" : "BROWSING HISTORY";
      hud.pickerPrefix.textContent = "/";
    }

    hud.pickerCount.textContent = `${list.length} items`;
    hud.pickerInputWrap.classList.toggle("active", state.picker.searching);
    hud.pickerList.replaceChildren();

    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "picker-empty";
      empty.textContent =
        state.picker.kind === "bookmarks"
          ? isSearch
            ? "No matching bookmarks."
            : "Empty folder. Press h to go back, B to bookmark, or Cmd+, to import from Chrome."
          : "No matching history entries.";
      hud.pickerList.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    list.slice(0, 160).forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = idx === state.picker.cursor ? "picker-row selected" : "picker-row";

      const badge = document.createElement("span");
      if (item.kind === "folder") {
        badge.className = "picker-badge picker-badge-folder";
        badge.textContent = "▸ DIR";
      } else if (item.kind === "quickmark") {
        badge.className = "picker-badge picker-badge-qm";
        badge.textContent = item.badge || "";
      } else if (item.kind === "history") {
        badge.className = "picker-badge picker-badge-hist";
        badge.textContent = item.badge || "";
      } else {
        badge.className = "picker-badge";
        badge.textContent = "★";
      }

      const meta = document.createElement("div");
      meta.className = "picker-meta";
      const title = document.createElement("div");
      title.className = "picker-title";
      title.textContent = item.title;
      const sub = document.createElement("div");
      sub.className = "picker-url";
      if (item.kind === "folder") {
        sub.textContent = item.url;
      } else if (isSearch && item.folder) {
        sub.textContent = `[${item.folder}]  ${item.url}`;
      } else {
        sub.textContent = item.url;
      }
      meta.appendChild(title);
      meta.appendChild(sub);

      row.appendChild(badge);
      row.appendChild(meta);
      row.addEventListener("click", (ev) => {
        state.picker.cursor = idx;
        activatePickedItem(ev.metaKey || ev.shiftKey);
      });
      frag.appendChild(row);
    });
    hud.pickerList.appendChild(frag);
    const active = hud.pickerList.children[state.picker.cursor];
    if (active) active.scrollIntoView({ block: "nearest" });
  }
