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

  function extractHostname(rawUrl) {
    const s = String(rawUrl || "").trim();
    if (!s) return "";
    try {
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
      return new URL(withScheme).hostname.toLowerCase().replace(/^www\./, "");
    } catch (_) {
      return s
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/^www\./, "")
        .split(/[/?#:]/)[0];
    }
  }

  function extractRegistrableDomain(hostname) {
    const h = String(hostname || "").toLowerCase().replace(/^www\./, "");
    if (!h) return "";
    const parts = h.split(".").filter(Boolean);
    if (parts.length <= 2) return h;
    const tld = parts[parts.length - 1];
    const sld = parts[parts.length - 2];
    // Handle multi-part public suffixes (.com.br, .gov.br, .org.br, .co.uk, .com.au, etc.)
    // so `app.example.com.br` resolves to `example.com.br` instead of `com.br`!
    const multiPartSlds = new Set(["com", "co", "org", "net", "gov", "edu", "ac", "mil", "ind", "inf", "app", "dev"]);
    if (tld.length === 2 && multiPartSlds.has(sld) && parts.length >= 3) {
      return parts.slice(-3).join(".");
    }
    return parts.slice(-2).join(".");
  }

  function scoreCredentialMatch(pageHost, pageReg, pageBrand, pageUser, title, urls, username) {
    let rank = 0;
    const uList = Array.isArray(urls) ? urls : urls ? [urls] : [];
    for (const u of uList) {
      const itemHost = extractHostname(u);
      if (!itemHost) continue;
      const itemReg = extractRegistrableDomain(itemHost);
      if (pageHost && itemHost === pageHost) {
        rank = Math.max(rank, 4);
      } else if (pageReg && itemReg && itemReg === pageReg) {
        rank = Math.max(rank, 3);
      } else if (pageBrand.length >= 4 && itemHost.includes(pageBrand)) {
        rank = Math.max(rank, 2);
      }
    }
    const t = String(title || "").toLowerCase();
    if (rank === 0 && pageBrand.length >= 4 && t.includes(pageBrand)) {
      rank = 1;
    }
    // Boost if the email/username already typed on the page matches this credential's username.
    const pu = String(pageUser || "").trim().toLowerCase();
    const iu = String(username || "").trim().toLowerCase();
    if (pu && iu && (iu === pu || (rank >= 2 && iu.includes(pu)))) {
      rank += 2;
    }
    return rank;
  }

  function openSavedPasswordsOverlay(entries) {
    if (!hud) mountHud();
    toggleHelp(false);
    cancelHints(false);

    const host = (window.location.hostname || "").toLowerCase().replace(/^www\./, "");
    const pageReg = extractRegistrableDomain(host);
    const pageBrand = pageReg.split(".")[0] || "";
    const pageUser = detectPageUsername();
    const items = (Array.isArray(entries) ? entries : []).map((e) => {
      const rank = scoreCredentialMatch(host, pageReg, pageBrand, pageUser, e.title, e.url, e.username);
      return {
        kind: "saved_pw",
        id: e.id,
        title: e.title || e.url || "Login",
        username: e.username || "",
        badge: rank >= 3 ? "MATCH" : "KEY",
        url: e.username || e.url || "",
        rank,
      };
    });
    items.sort((a, b) => b.rank - a.rank || a.title.localeCompare(b.title));

    state.picker = {
      kind: "saved_pw",
      items,
      visible: [],
      folderPath: [],
      query: "",
      searchScope: "all",
      searching: false,
      cursor: 0,
      pendingKey: "",
      pendingTimer: null,
    };

    hud.pickerWrap.classList.add("otp-side");
    hud.pickerInput.value = "";
    hud.pickerInput.placeholder = "/ filter saved logins · Enter fill · Shift+Enter login";
    hud.pickerWrap.style.display = "flex";
    setMode(MODES.PICKER);

    try {
      if (typeof hud.host.showPopover === "function") {
        if (hud.host.matches(":popover-open")) hud.host.hidePopover();
        hud.host.showPopover();
      }
    } catch (_) {}

    hud.pickerInput.blur();
    refreshPickerVisible();
  }

  function openOnePasswordOverlay(entries) {
    if (!hud) mountHud();
    toggleHelp(false);
    cancelHints(false);

    const host = (window.location.hostname || "").toLowerCase().replace(/^www\./, "");
    const pageReg = extractRegistrableDomain(host);
    const pageBrand = pageReg.split(".")[0] || "";
    const pageUser = detectPageUsername();
    const items = (Array.isArray(entries) ? entries : []).map((e) => {
      const urls = Array.isArray(e.urls) ? e.urls : [];
      const rank = scoreCredentialMatch(host, pageReg, pageBrand, pageUser, e.title, urls, e.username);
      return {
        kind: "1password",
        id: e.id,
        title: e.title || "Login",
        username: e.username || "",
        badge: rank >= 3 ? "MATCH" : "1P",
        url: e.username || (urls[0] || ""),
        rank,
      };
    });
    items.sort((a, b) => b.rank - a.rank || a.title.localeCompare(b.title));

    // Action rows right inside the 1Password drawer so users can create a new login
    // or generate & fill a strong password without leaving the page.
    items.unshift(
      {
        kind: "1password_new",
        id: "__op_new__",
        title: "New Login in 1Password",
        badge: "+ NEW",
        url: "Press n — create & autofill with strong password",
        rank: 99,
      },
      {
        kind: "1password_gen",
        id: "__op_gen__",
        title: "Generate Strong Password",
        badge: "⚡ GEN",
        url: "Press p — fill password fields & copy to clipboard",
        rank: 98,
      }
    );

    state.picker = {
      kind: "1password",
      items,
      visible: [],
      folderPath: [],
      query: "",
      searchScope: "all",
      searching: false,
      creating: false,
      cursor: items.some((x) => x.kind === "1password" && x.rank >= 3) ? 2 : 0,
      pendingKey: "",
      pendingTimer: null,
    };

    hud.pickerWrap.classList.add("otp-side");
    if (hud.opCreateForm) hud.opCreateForm.classList.remove("open");
    if (hud.pickerList) hud.pickerList.style.display = "";
    if (hud.pickerInputWrap) hud.pickerInputWrap.style.display = "";
    hud.pickerInput.value = "";
    hud.pickerInput.placeholder = "/ filter 1Password · Enter fill · n new login · p generate pw";
    hud.pickerWrap.style.display = "flex";
    setMode(MODES.PICKER);

    try {
      if (typeof hud.host.showPopover === "function") {
        if (hud.host.matches(":popover-open")) hud.host.hidePopover();
        hud.host.showPopover();
      }
    } catch (_) {}

    hud.pickerInput.blur();
    refreshPickerVisible();
  }

  function setNativeInputValue(input, value) {
    try {
      const proto =
        input.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(input, value);
      else input.value = value;
    } catch (_) {
      input.value = value;
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function fillOnePasswordCredentials(creds, autoSubmit) {
    if (!creds) return;
    const pwInputs = queryAllDeep('input[type="password"]:not([disabled])').filter((el) =>
      isVisible(el)
    );
    const pwInput = pwInputs[0] || null;

    // If this is a 2FA / OTP screen (e.g. Slack's 6-box code screen or a single TOTP input
    // with no password field) and 1Password returned a TOTP code, fill the OTP directly!
    const singleCharBoxes = queryAllDeep(
      'input[maxlength="1"]:not([type="hidden"]):not([disabled])'
    ).filter((el) => isVisible(el));
    if (!pwInput && creds.totp && singleCharBoxes.length >= 4) {
      fillOtpCodeIntoPage(creds.totp, singleCharBoxes[0], autoSubmit);
      return;
    }

    const userSelectors = [
      'input[autocomplete="username"]:not([disabled])',
      'input[autocomplete="email"]:not([disabled])',
      'input[type="email"]:not([disabled])',
      'input[name*="email" i]:not([disabled])',
      'input[name*="user" i]:not([disabled])',
      'input[name*="login" i]:not([disabled])',
      'input[id*="email" i]:not([disabled])',
      'input[id*="user" i]:not([disabled])',
      'input[type="text"]:not([disabled])',
    ];
    let userInput = null;
    for (const sel of userSelectors) {
      for (const el of queryAllDeep(sel)) {
        if (el !== pwInput && isVisible(el)) {
          userInput = el;
          break;
        }
      }
      if (userInput) break;
    }

    let filled = [];
    if (userInput && creds.username) {
      state.allowInsert = true;
      userInput.focus();
      setNativeInputValue(userInput, creds.username);
      filled.push("username");
    }
    if (pwInput && creds.password) {
      state.allowInsert = true;
      pwInput.focus();
      setNativeInputValue(pwInput, creds.password);
      // If this is a signup / change-password form with a second Confirm Password field, fill it too.
      if (pwInputs.length === 2 && !pwInputs[1].value) {
        setNativeInputValue(pwInputs[1], creds.password);
      }
      filled.push("password");
    }

    if (filled.length === 0) {
      if (creds.totp) {
        fillOtpCodeIntoPage(creds.totp, null, autoSubmit);
        return;
      }
      showToast(`1Password: no login inputs found on page`, 2600, true);
      return;
    }

    if (autoSubmit) {
      const anchor = pwInput || userInput;
      const form = anchor && (anchor.form || (anchor.closest && anchor.closest("form")));
      if (form) {
        setTimeout(() => {
          if (typeof form.requestSubmit === "function") form.requestSubmit();
          else form.submit();
        }, 50);
      }
    }

    const otpNote = creds.totp ? " · 2FA code copied" : "";
    showToast(`1Password filled ${filled.join(" + ")} (${creds.title})${otpNote}`, 2800);
  }

  function openOtpOverlay(entries) {
    if (!hud) mountHud();
    toggleHelp(false);
    cancelHints(false);

    const activeEl = getDeepActiveElement();
    const rememberedInput = isEditable(activeEl) ? activeEl : null;

    // Sort accounts so any issuer matching current hostname/title bubbles to #1.
    const host = (window.location.hostname || "").toLowerCase();
    const pageTitle = (document.title || "").toLowerCase();
    const items = (Array.isArray(entries) ? entries : []).map((e) => {
      const iss = (e.issuer || "").toLowerCase();
      const acc = (e.account || "").toLowerCase();
      let rank = 0;
      if (iss && (host.includes(iss) || pageTitle.includes(iss))) rank = 2;
      else if (acc && host.includes(acc)) rank = 1;
      return {
        kind: "otp",
        id: e.id,
        title: e.issuer || e.account || "Account",
        account: e.issuer ? e.account || "" : "",
        code: e.code || "",
        remaining: e.remaining || 30,
        badge: e.code ? `${e.code.slice(0, 3)} ${e.code.slice(3)}` : "------",
        url: `${e.issuer ? (e.account ? e.account + " · " : "") : ""}${e.remaining || 30}s`,
        rank,
      };
    });
    items.sort((a, b) => b.rank - a.rank);

    const sameOtp = state.picker && state.picker.kind === "otp";
    const prevQuery = sameOtp ? state.picker.query : "";
    const prevCursor = sameOtp ? state.picker.cursor : 0;

    state.picker = {
      kind: "otp",
      items,
      visible: [],
      folderPath: [],
      query: prevQuery,
      searchScope: "all",
      searching: false,
      cursor: prevCursor,
      pendingKey: "",
      pendingTimer: null,
      targetInput: sameOtp && state.picker.targetInput ? state.picker.targetInput : rememberedInput,
    };

    hud.pickerWrap.classList.add("otp-side");
    hud.pickerInput.value = prevQuery;
    hud.pickerInput.placeholder = "/ filter 2FA accounts · Enter fill · Shift+Enter fill & submit";
    hud.pickerWrap.style.display = "flex";
    setMode(MODES.PICKER);

    try {
      if (typeof hud.host.showPopover === "function") {
        if (hud.host.matches(":popover-open")) hud.host.hidePopover();
        hud.host.showPopover();
      }
    } catch (_) {}

    hud.pickerInput.blur();
    refreshPickerVisible();
  }

  function findBestOtpInput(preferred) {
    if (preferred && document.contains(preferred) && isVisible(preferred)) {
      return preferred;
    }
    const selectors = [
      'input[autocomplete="one-time-code"]',
      'input[name*="otp" i]',
      'input[name*="totp" i]',
      'input[name*="2fa" i]',
      'input[id*="otp" i]',
      'input[id*="code" i]',
      'input[inputmode="numeric"]',
      'input[type="text"]:not([disabled])',
      'input[type="tel"]:not([disabled])',
      'input[type="number"]:not([disabled])',
    ];
    for (const sel of selectors) {
      for (const el of queryAllDeep(sel)) {
        if (isVisible(el)) return el;
      }
    }
    return null;
  }

  function fillOtpCodeIntoPage(code, targetInput, autoSubmit) {
    ipcSend({ type: "copy_text", text: code });
    const input = findBestOtpInput(targetInput);
    if (!input) {
      showToast(`Copied 2FA code ${code} (no input found on page)`);
      return;
    }

    state.allowInsert = true;
    input.focus();

    // Use native value setter so React / Vue / Angular controlled inputs detect the change.
    try {
      const proto =
        input.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(input, code);
      else input.value = code;
    } catch (_) {
      input.value = code;
    }

    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));

    if (autoSubmit) {
      const form = input.form || (input.closest && input.closest("form"));
      if (form) {
        setTimeout(() => {
          if (typeof form.requestSubmit === "function") form.requestSubmit();
          else form.submit();
        }, 40);
        showToast(`Filled & submitted 2FA code ${code}`);
        return;
      }
    }
    showToast(`Filled 2FA code ${code} (also copied)`);
  }

  function generateStrongPasswordClient(len = 20) {
    const lower = "abcdefghijkmnopqrstuvwxyz";
    const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    const digits = "23456789";
    const symbols = "!@#$%^&*()-_=+";
    const all = lower + upper + digits + symbols;
    const rand = (max) => {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      return buf[0] % max;
    };
    const chars = [
      lower[rand(lower.length)],
      upper[rand(upper.length)],
      digits[rand(digits.length)],
      symbols[rand(symbols.length)],
    ];
    for (let i = chars.length; i < len; i++) {
      chars.push(all[rand(all.length)]);
    }
    for (let i = chars.length - 1; i > 0; i--) {
      const j = rand(i + 1);
      const tmp = chars[i];
      chars[i] = chars[j];
      chars[j] = tmp;
    }
    return chars.join("");
  }

  function detectPageUsername() {
    const selectors = [
      'input[autocomplete="username"]:not([disabled])',
      'input[autocomplete="email"]:not([disabled])',
      'input[type="email"]:not([disabled])',
      'input[name*="email" i]:not([disabled])',
      'input[name*="user" i]:not([disabled])',
    ];
    for (const sel of selectors) {
      for (const el of queryAllDeep(sel)) {
        if (isVisible(el) && el.value && el.value.trim()) {
          return el.value.trim();
        }
      }
    }
    return "";
  }

  function fillGeneratedPasswordIntoPage() {
    const pw = generateStrongPasswordClient(20);
    ipcSend({ type: "copy_text", text: pw });
    closeLibraryPicker();
    const pwInputs = queryAllDeep('input[type="password"]:not([disabled])').filter((el) =>
      isVisible(el)
    );
    if (pwInputs.length > 0) {
      state.allowInsert = true;
      pwInputs[0].focus();
      for (const el of pwInputs.slice(0, 2)) {
        setNativeInputValue(el, pw);
      }
      showToast(
        pwInputs.length >= 2
          ? "Strong password generated · filled both fields & copied!"
          : "Strong password generated · filled & copied!"
      );
    } else {
      showToast("Strong password generated & copied to clipboard!");
    }
  }

  function openOpCreateForm() {
    if (!hud || !state.picker || !hud.opCreateForm) return;
    state.picker.creating = true;
    state.picker.editingOpId = null;
    state.picker.searching = false;
    const host = (window.location.hostname || "").replace(/^www\./, "");
    const prettyTitle = host
      ? host.split(".")[0].replace(/^\w/, (c) => c.toUpperCase())
      : document.title || "New Login";
    if (hud.opNewTitle) hud.opNewTitle.value = prettyTitle;
    if (hud.opNewUrl) hud.opNewUrl.value = window.location.origin + window.location.pathname;
    const detectedUser = detectPageUsername();
    if (hud.opNewUser) hud.opNewUser.value = detectedUser;
    if (hud.opNewPass) hud.opNewPass.value = generateStrongPasswordClient(20);
    if (hud.opSaveBtn) hud.opSaveBtn.textContent = "Save to 1Password & Fill";
    if (hud.pickerTitle) hud.pickerTitle.textContent = "1PASSWORD — NEW LOGIN (Enter save · Ctrl+G regen · Esc back)";
    if (hud.pickerCount) hud.pickerCount.textContent = "NEW";
    if (hud.pickerInputWrap) hud.pickerInputWrap.style.display = "none";
    if (hud.pickerList) hud.pickerList.style.display = "none";
    hud.opCreateForm.classList.add("open");
    if (!detectedUser && hud.opNewUser) {
      hud.opNewUser.focus();
    } else if (hud.opNewTitle) {
      hud.opNewTitle.focus();
      hud.opNewTitle.select();
    }
  }

  function openOpEditForm(item) {
    if (!item) return;
    ensureHud();
    if (!hud || !hud.opCreateForm) return;
    if (!state.picker || state.picker.kind !== "1password") {
      state.picker = {
        kind: "1password",
        items: [],
        visible: [],
        folderPath: [],
        query: "",
        searchScope: "all",
        searching: false,
        creating: true,
        editingOpId: item.id,
        cursor: 0,
        pendingKey: "",
        pendingTimer: null,
      };
      hud.pickerWrap.classList.add("otp-side");
      hud.pickerWrap.style.display = "flex";
      setMode(MODES.PICKER);
      try {
        if (typeof hud.host.showPopover === "function") {
          if (hud.host.matches(":popover-open")) hud.host.hidePopover();
          hud.host.showPopover();
        }
      } catch (_) {}
    } else {
      state.picker.creating = true;
      state.picker.editingOpId = item.id;
      state.picker.searching = false;
    }
    if (hud.opNewTitle) hud.opNewTitle.value = item.title || "";
    if (hud.opNewUrl) hud.opNewUrl.value = item.url || "";
    if (hud.opNewUser) hud.opNewUser.value = item.username || "";
    if (hud.opNewPass) hud.opNewPass.value = item.password || "";
    if (hud.opSaveBtn) hud.opSaveBtn.textContent = "Save Changes to 1Password";
    if (hud.pickerTitle) hud.pickerTitle.textContent = "1PASSWORD — EDIT LOGIN (Enter save · Ctrl+G gen pw · Esc back)";
    if (hud.pickerCount) hud.pickerCount.textContent = "EDIT";
    if (hud.pickerInputWrap) hud.pickerInputWrap.style.display = "none";
    if (hud.pickerList) hud.pickerList.style.display = "none";
    hud.opCreateForm.classList.add("open");
    if (hud.opNewTitle) {
      hud.opNewTitle.focus();
      hud.opNewTitle.select();
    }
  }

  function closeOpCreateForm() {
    if (!hud || !state.picker) return;
    state.picker.creating = false;
    state.picker.editingOpId = null;
    if (hud.opCreateForm) hud.opCreateForm.classList.remove("open");
    if (hud.pickerInputWrap) hud.pickerInputWrap.style.display = "";
    if (hud.pickerList) hud.pickerList.style.display = "";
    if (state.picker.items.length === 0) {
      closeLibraryPicker();
      return;
    }
    renderPicker();
  }

  function submitOpCreateForm() {
    if (!hud || !state.picker || !state.picker.creating) return;
    const title = hud.opNewTitle ? hud.opNewTitle.value.trim() : "";
    const url = hud.opNewUrl ? hud.opNewUrl.value.trim() : "";
    const username = hud.opNewUser ? hud.opNewUser.value.trim() : "";
    const password = hud.opNewPass ? hud.opNewPass.value : "";
    const editId = state.picker.editingOpId || null;
    closeLibraryPicker();
    if (editId) {
      ipcSend({
        type: "update_one_password_login",
        id: editId,
        title,
        url,
        username,
        password,
      });
    } else {
      ipcSend({
        type: "create_one_password_login",
        title,
        url,
        username,
        password,
      });
    }
  }

  function closeLibraryPicker() {
    if (hud && hud.opCreateForm) hud.opCreateForm.classList.remove("open");
    if (hud && hud.pickerInputWrap) hud.pickerInputWrap.style.display = "";
    if (hud && hud.pickerList) hud.pickerList.style.display = "";
    if (!hud) return;
    if (state.picker && state.picker.pendingTimer) {
      clearTimeout(state.picker.pendingTimer);
    }
    hud.pickerWrap.classList.remove("otp-side");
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

    if (item.kind === "saved_pw") {
      closeLibraryPicker();
      ipcSend({ type: "fill_saved_password", id: item.id, auto_submit: Boolean(newTab) });
      return;
    }

    if (item.kind === "1password_new") {
      openOpCreateForm();
      return;
    }

    if (item.kind === "1password_gen") {
      fillGeneratedPasswordIntoPage();
      return;
    }

    if (item.kind === "1password") {
      closeLibraryPicker();
      ipcSend({ type: "fill_one_password", id: item.id, auto_submit: Boolean(newTab) });
      return;
    }

    if (item.kind === "otp") {
      const targetInput = state.picker.targetInput;
      closeLibraryPicker();
      fillOtpCodeIntoPage(item.code, targetInput, Boolean(newTab));
      return;
    }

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
    state.picker.confirmDelete = item;
    renderPicker();
  }

  function confirmDeletePickedItem() {
    if (!state.picker || !state.picker.confirmDelete) return;
    const item = state.picker.confirmDelete;
    state.picker.confirmDelete = null;
    if (item.kind === "quickmark") {
      ipcSend({ type: "remove_quickmark", key: item.key });
    } else if (item.kind === "bookmark") {
      ipcSend({ type: "remove_bookmark", url: item.url });
    } else if (item.kind === "history") {
      ipcSend({ type: "remove_history", url: item.url });
    }
    renderPicker();
  }

  function handlePickerKey(e) {
    if (!state.picker) return;
    if (state.picker.creating) {
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        closeOpCreateForm();
      }
      return;
    }
    if (state.picker.searching) return;

    if (state.picker.confirmDelete) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "y" || e.key === "Y" || e.key === "Enter") {
        confirmDeletePickedItem();
      } else if (e.key === "n" || e.key === "N" || e.key === "Escape" || e.key === "q") {
        state.picker.confirmDelete = null;
        renderPicker();
      }
      return;
    }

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
      case "u":
        ipcSend({ type: "undo_store" });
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
      case "e":
        if (state.picker.kind === "1password") {
          const item = state.picker.visible[state.picker.cursor];
          if (item && item.kind === "1password" && item.id) {
            ipcSend({ type: "request_one_password_edit", id: item.id });
          }
        }
        break;
      case "n":
        if (state.picker.kind === "1password") {
          openOpCreateForm();
        }
        break;
      case "p":
        if (state.picker.kind === "1password" || state.picker.kind === "saved_pw") {
          fillGeneratedPasswordIntoPage();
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
    } else if (state.picker.kind === "saved_pw") {
      hud.pickerTitle.textContent = isSearch
        ? "PASSWORDS — SEARCH"
        : "PASSWORDS (Enter fill · Shift+Enter login)";
      hud.pickerPrefix.textContent = "/";
    } else if (state.picker.kind === "1password") {
      hud.pickerTitle.textContent = isSearch
        ? "1PASSWORD — SEARCH"
        : "1PASSWORD (Enter fill · e edit · n new · p gen)";
      hud.pickerPrefix.textContent = "/";
    } else if (state.picker.kind === "otp") {
      hud.pickerTitle.textContent = isSearch ? "2FA QUICK FILL — SEARCH" : "2FA QUICK FILL (Enter fill · Shift+Enter submit)";
      hud.pickerPrefix.textContent = "/";
    } else {
      hud.pickerTitle.textContent = isSearch ? "HISTORY — SEARCH" : "BROWSING HISTORY";
      hud.pickerPrefix.textContent = "/";
    }

    if (state.picker.confirmDelete) {
      hud.pickerTitle.textContent = `DELETE "${(state.picker.confirmDelete.title || "").slice(0, 36)}"?  (y/Enter = yes · n/Esc = no)`;
      hud.pickerTitle.style.color = "#f87171";
    } else {
      hud.pickerTitle.style.color = "";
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
      } else if (
        item.kind === "quickmark" ||
        item.kind === "otp" ||
        item.kind === "1password" ||
        item.kind === "1password_new" ||
        item.kind === "1password_gen" ||
        item.kind === "saved_pw"
      ) {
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
