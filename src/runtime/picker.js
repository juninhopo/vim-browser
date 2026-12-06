  // -------------------- BOOKMARKS, QUICKMARKS & HISTORY PICKER (PHASE 5) --------------------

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
          badge: bm.folder || "BM",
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

    const prevQuery = state.picker && state.picker.kind === kind ? hud.pickerInput.value : "";
    const prevCursor = state.picker && state.picker.kind === kind ? state.picker.cursor : 0;

    state.picker = {
      kind,
      items,
      filtered: items,
      cursor: prevCursor,
    };

    hud.pickerTitle.textContent =
      kind === "bookmarks" ? "BOOKMARKS & QUICKMARKS" : "BROWSING HISTORY";
    hud.pickerInput.placeholder =
      kind === "bookmarks"
        ? "Fuzzy search bookmarks or quickmarks..."
        : "Fuzzy search browsing history...";
    hud.pickerInput.value = prevQuery;
    hud.pickerWrap.style.display = "flex";
    setMode(MODES.PICKER);

    try {
      if (typeof hud.host.showPopover === "function") {
        if (hud.host.matches(":popover-open")) hud.host.hidePopover();
        hud.host.showPopover();
      }
    } catch (_) {}

    filterPicker(prevQuery);
    hud.pickerInput.focus();
  }

  function closeLibraryPicker() {
    if (!hud) return;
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

  function filterPicker(query) {
    if (!state.picker) return;
    const q = (query || "").trim();
    const scored = [];
    for (const item of state.picker.items) {
      const hay = `${item.badge || ""} ${item.title || ""} ${item.url || ""}`;
      const score = fuzzyScore(hay, q);
      if (score >= 0) scored.push({ item, score });
    }
    if (q) scored.sort((a, b) => b.score - a.score);
    state.picker.filtered = scored.map((s) => s.item);
    if (state.picker.cursor >= state.picker.filtered.length) {
      state.picker.cursor = Math.max(0, state.picker.filtered.length - 1);
    }
    renderPicker();
  }

  function openPickedItem(newTab) {
    if (!state.picker) return;
    const item = state.picker.filtered[state.picker.cursor];
    if (!item) return;
    closeLibraryPicker();
    if (newTab) {
      ipcSend({ type: "new_tab", url: item.url, open_cmd: false });
    } else {
      ipcSend({ type: "navigate", url: item.url });
    }
  }

  function deletePickedItem() {
    if (!state.picker) return;
    const item = state.picker.filtered[state.picker.cursor];
    if (!item) return;
    if (item.kind === "quickmark") {
      ipcSend({ type: "remove_quickmark", key: item.key });
    } else if (item.kind === "bookmark") {
      ipcSend({ type: "remove_bookmark", url: item.url });
    } else if (item.kind === "history") {
      ipcSend({ type: "remove_history", url: item.url });
    }
  }

  function renderPicker() {
    if (!hud || !state.picker) return;
    const list = state.picker.filtered;
    hud.pickerCount.textContent = `${list.length} items`;
    hud.pickerList.innerHTML = "";

    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "picker-empty";
      empty.textContent =
        state.picker.kind === "bookmarks"
          ? "No bookmarks yet. Press B to bookmark this page, m<key> for quickmark, or :import-chrome."
          : "No matching history entries.";
      hud.pickerList.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    list.slice(0, 120).forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = idx === state.picker.cursor ? "picker-row selected" : "picker-row";

      const badge = document.createElement("span");
      badge.className =
        item.kind === "quickmark"
          ? "picker-badge picker-badge-qm"
          : item.kind === "history"
            ? "picker-badge picker-badge-hist"
            : "picker-badge";
      badge.textContent = item.badge || "";

      const meta = document.createElement("div");
      meta.className = "picker-meta";
      const title = document.createElement("div");
      title.className = "picker-title";
      title.textContent = item.title;
      const url = document.createElement("div");
      url.className = "picker-url";
      url.textContent = item.url;
      meta.appendChild(title);
      meta.appendChild(url);

      row.appendChild(badge);
      row.appendChild(meta);
      row.addEventListener("click", (ev) => {
        state.picker.cursor = idx;
        openPickedItem(ev.metaKey || ev.shiftKey);
      });
      frag.appendChild(row);
    });
    hud.pickerList.appendChild(frag);
    const active = hud.pickerList.children[state.picker.cursor];
    if (active) active.scrollIntoView({ block: "nearest" });
  }

  function yankUrl() {
    const url = window.location.href;
    ipcSend({ type: "copy_text", text: url });
    showToast(`Copied: ${url}`);
  }

