  // -------------------- CONVERSATIONAL VOICE ASSISTANT (PT-BR & EN) --------------------
  // Triggered by Ctrl+Shift+Space or :assist. Listens hands-free (auto-VAD), executes
  // browser actions, highlights candidate buttons with an emerald box, asks confirmation
  // when ambiguous ("É esse aqui?"), and speaks back via macOS native TTS.

  const voiceAgent = {
    pendingCandidates: [],
    pendingIdx: 0,
    awaitingInputEl: null,
    awaitingInputSubmit: false,
    awaitingSendEl: null,
    hlBox: null,
    hlTag: null,
  };

  function clearVoiceHighlight() {
    if (voiceAgent.hlBox && voiceAgent.hlBox.parentNode) {
      voiceAgent.hlBox.parentNode.removeChild(voiceAgent.hlBox);
    }
    if (voiceAgent.hlTag && voiceAgent.hlTag.parentNode) {
      voiceAgent.hlTag.parentNode.removeChild(voiceAgent.hlTag);
    }
    voiceAgent.hlBox = null;
    voiceAgent.hlTag = null;
  }

  function showVoiceHighlight(rect, label) {
    clearVoiceHighlight();
    if (!hud || !hud.rootEl || !rect) return;
    const box = document.createElement("div");
    box.style.cssText = `
      position: fixed;
      left: ${Math.max(0, rect.left - 3)}px;
      top: ${Math.max(0, rect.top - 3)}px;
      width: ${rect.width + 6}px;
      height: ${rect.height + 6}px;
      border: 3px solid #34d399;
      background: rgba(52, 211, 153, 0.16);
      border-radius: 6px;
      box-shadow: 0 0 18px rgba(52, 211, 153, 0.65);
      pointer-events: none;
      z-index: 2147483647;
    `;
    const tag = document.createElement("div");
    tag.style.cssText = `
      position: fixed;
      left: ${Math.max(4, Math.min(window.innerWidth - 220, rect.left))}px;
      top: ${Math.max(4, rect.top - 26)}px;
      background: #0d111a;
      color: #34d399;
      border: 1px solid #34d399;
      border-radius: 5px;
      padding: 2px 8px;
      font-size: 11px;
      font-weight: 700;
      pointer-events: none;
      z-index: 2147483647;
      box-shadow: 0 4px 14px rgba(0,0,0,0.5);
    `;
    tag.textContent = label || "É esse?";
    hud.rootEl.appendChild(box);
    hud.rootEl.appendChild(tag);
    voiceAgent.hlBox = box;
    voiceAgent.hlTag = tag;
  }

  function voiceSpeak(text, continueListening = true) {
    showToast(`🎙 ${text}`, 3200);
    ipcSend({
      type: "voice_speak",
      text,
      continue_listening: Boolean(continueListening),
    });
  }

  function normalizeSpeech(s) {
    return String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[.,!?;:'"()[\]]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function clickVoiceCandidate(cand) {
    clearVoiceHighlight();
    voiceAgent.pendingCandidates = [];
    voiceAgent.pendingIdx = 0;
    if (!cand) return;
    executeHintTarget("click", cand);
  }

  function elementSpeechLabel(el) {
    if (!el) return "";
    const parts = [
      el.getAttribute && el.getAttribute("aria-label"),
      el.getAttribute && el.getAttribute("title"),
      el.getAttribute && el.getAttribute("placeholder"),
      el.innerText || el.textContent,
      el.value,
    ]
      .filter(Boolean)
      .map((s) => String(s).replace(/\s+/g, " ").trim())
      .filter((s) => s.length > 0);
    return (parts[0] || el.tagName || "botão").slice(0, 48);
  }

  function findVoiceClickCandidates(query, regionHint) {
    const targets = collectClickableTargets();
    const qNorm = normalizeSpeech(query);
    const qTokens = qNorm ? qNorm.split(" ").filter((t) => t.length > 1) : [];
    const vh = window.innerHeight;
    const vw = window.innerWidth;

    const scored = [];
    for (const t of targets) {
      const label = elementSpeechLabel(t.el);
      const lNorm = normalizeSpeech(label);
      const r = t.rect;
      const cx = r.left + r.width * 0.5;
      const cy = r.top + r.height * 0.5;

      let score = 0;
      if (qNorm) {
        if (lNorm === qNorm) score += 120;
        else if (lNorm.startsWith(qNorm)) score += 90;
        else if (lNorm.includes(qNorm)) score += 70;
        else if (qTokens.length > 0) {
          let hits = 0;
          for (const tok of qTokens) {
            if (lNorm.includes(tok)) hits++;
          }
          if (hits === 0) continue;
          score += Math.round((hits / qTokens.length) * 60);
        } else {
          continue;
        }
      } else {
        score += 10;
      }

      if (regionHint === "top" && cy < vh * 0.25) score += 45;
      else if (regionHint === "bottom" && cy > vh * 0.72) score += 45;
      else if (regionHint === "left" && cx < vw * 0.3) score += 45;
      else if (regionHint === "right" && cx > vw * 0.7) score += 45;
      else if (regionHint) score -= 20;

      if (score > 0) {
        scored.push({ ...t, label, score });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 6);
  }

  function presentNextCandidate() {
    const list = voiceAgent.pendingCandidates;
    if (voiceAgent.pendingIdx >= list.length) {
      clearVoiceHighlight();
      voiceAgent.pendingCandidates = [];
      voiceAgent.pendingIdx = 0;
      voiceSpeak("Não achei mais opções parecidas. Qual outro botão você quer?", true);
      return;
    }
    const cand = list[voiceAgent.pendingIdx];
    showVoiceHighlight(cand.rect, `É esse? "${cand.label}"`);
    voiceSpeak(`Achei "${cand.label}". É esse que eu clico?`, true);
  }

  function findVisibleInputs() {
    const els = queryAllDeep(
      "textarea, input:not([type='hidden']):not([type='submit']):not([type='button']):not([type='checkbox']):not([type='radio']), [contenteditable='true'], [role='textbox'], [role='combobox']"
    );
    const out = [];
    for (const el of els) {
      if (hud && hud.host.contains(el)) continue;
      if (!isVisible(el, 8)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 16) continue;
      const label = elementSpeechLabel(el);
      const isSearch =
        (el.type && el.type.toLowerCase() === "search") ||
        /pesquis|search|busca|google|q$/i.test(
          `${el.name || ""} ${el.id || ""} ${el.placeholder || ""} ${el.getAttribute("aria-label") || ""}`
        );
      out.push({ el, rect: r, label, isSearch, score: (isSearch ? 100 : 0) + r.width });
    }
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  function fillAndOptionallySubmit(el, text, autoSubmit) {
    if (!el || !el.isConnected) return false;
    state.allowInsert = true;
    el.focus && el.focus();
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA") {
      const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      try {
        document.execCommand("insertText", false, text);
      } catch (_) {
        el.textContent = text;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    if (autoSubmit) {
      const form = el.closest && el.closest("form");
      if (form && typeof form.requestSubmit === "function") {
        try {
          form.requestSubmit();
          return true;
        } catch (_) {}
      }
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })
      );
      el.dispatchEvent(
        new KeyboardEvent("keypress", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })
      );
      el.dispatchEvent(
        new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })
      );
    }
    return true;
  }

  window.__VIM_VOICE_COMMAND__ = (rawText) => {
    const raw = String(rawText || "").trim();
    const norm = normalizeSpeech(raw);
    if (!norm) {
      voiceSpeak("Não entendi. Pode repetir?", true);
      return;
    }

    // 1. Stop / end conversation commands
    if (
      /^(para|parar|chega|tchau|obrigado|obrigada|valeu|cancelar|sair|stop|cancel|bye|thanks|done)$/.test(
        norm
      )
    ) {
      clearVoiceHighlight();
      voiceAgent.pendingCandidates = [];
      voiceAgent.awaitingInputEl = null;
      voiceAgent.awaitingSendEl = null;
      voiceSpeak("Beleza, encerrando o modo voz.", false);
      return;
    }

    // 1b. If we previously focused an input and asked "O que você quer digitar/pesquisar?"
    if (voiceAgent.awaitingInputEl) {
      const targetEl = voiceAgent.awaitingInputEl;
      const shouldSubmit = voiceAgent.awaitingInputSubmit;
      voiceAgent.awaitingInputEl = null;
      voiceAgent.awaitingInputSubmit = false;
      clearVoiceHighlight();
      if (fillAndOptionallySubmit(targetEl, raw, shouldSubmit)) {
        if (shouldSubmit) {
          voiceSpeak(`Pesquisando ${raw}.`, true);
        } else {
          voiceAgent.awaitingSendEl = targetEl;
          voiceSpeak(`Digitei "${raw}". Quer que eu envie?`, true);
        }
      } else {
        ipcSend({ type: "navigate", url: raw });
        voiceSpeak(`Pesquisando ${raw}.`, true);
      }
      return;
    }

    // 1c. If we typed into an input and asked "Quer que eu envie?"
    if (voiceAgent.awaitingSendEl) {
      const sendEl = voiceAgent.awaitingSendEl;
      voiceAgent.awaitingSendEl = null;
      if (/^(sim|envia|enviar|manda|mandar|pode|isso|yes|send|enter)$/.test(norm)) {
        sendEl.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })
        );
        const form = sendEl.closest && sendEl.closest("form");
        if (form && typeof form.requestSubmit === "function") {
          try { form.requestSubmit(); } catch (_) {}
        }
        voiceSpeak("Enviado!", true);
        return;
      }
      if (/^(nao|no|deixa|espera)$/.test(norm)) {
        voiceSpeak("Beleza, deixei digitado lá.", true);
        return;
      }
    }

    // 2. If waiting for confirmation on a highlighted button ("É esse?")
    if (voiceAgent.pendingCandidates.length > 0) {
      if (
        /^(sim|isso|esse|e esse|clica|pode clicar|confirma|ok|yes|yep|yeah|click|confirm|that one)$/.test(
          norm
        ) ||
        norm.includes("e esse") ||
        norm.includes("pode clicar")
      ) {
        const cand = voiceAgent.pendingCandidates[voiceAgent.pendingIdx];
        clickVoiceCandidate(cand);
        voiceSpeak(`Pronto, cliquei em ${cand.label}.`, true);
        return;
      }
      if (
        /^(nao|no|proximo|proxima|outro|outra|next|nope|errado)$/.test(norm) ||
        norm.includes("nao e esse") ||
        norm.includes("outro")
      ) {
        voiceAgent.pendingIdx++;
        presentNextCandidate();
        return;
      }
      // User gave a brand new command instead of yes/no — clear pending highlight and continue.
      clearVoiceHighlight();
      voiceAgent.pendingCandidates = [];
    }

    // 2b. Natural search / focus-input / type commands (PT-BR & EN)
    const directType = norm.match(/^(?:digita|digitar|escreve|escrever|type|write)\s+(.+)$/);
    if (directType && directType[1]) {
      const active = getDeepActiveElement();
      const targetEl = isEditable(active) ? active : (findVisibleInputs()[0]?.el || null);
      if (targetEl) {
        const idx = raw.search(/\s+/);
        const payload = idx >= 0 ? raw.slice(idx + 1).trim() : directType[1];
        fillAndOptionallySubmit(targetEl, payload, false);
        voiceAgent.awaitingSendEl = targetEl;
        voiceSpeak(`Digitei "${payload}". Quer que eu envie?`, true);
      } else {
        voiceSpeak("Não achei nenhum campo de texto visível na tela.", true);
      }
      return;
    }

    const directSearch = norm.match(
      /(?:pesquisa|pesquisar|busca|buscar|procura|procurar|search)\s+(?:por|sobre|for)?\s*(.+)$/
    );
    const wantsInputOrSearch =
      norm.includes("input") ||
      norm.includes("campo") ||
      norm.includes("caixa de texto") ||
      norm.includes("fazer uma pesquisa") ||
      norm.includes("pesquisar um negocio") ||
      norm.includes("pesquisar algo") ||
      norm.includes("pesquisa no google") ||
      norm.includes("pesquisa ai no google") ||
      norm.includes("search box");

    if (wantsInputOrSearch) {
      const inputs = findVisibleInputs();
      if (inputs.length > 0) {
        const best = inputs[0];
        state.allowInsert = true;
        best.el.focus && best.el.focus();
        showVoiceHighlight(best.rect, "Campo focado — fale o texto");
        voiceAgent.awaitingInputEl = best.el;
        voiceAgent.awaitingInputSubmit =
          norm.includes("pesquis") || norm.includes("busca") || norm.includes("search") || best.isSearch;
        voiceSpeak(
          voiceAgent.awaitingInputSubmit
            ? "Pronto, foquei na busca. O que você quer pesquisar?"
            : "Pronto, foquei no campo. O que você quer digitar?",
          true
        );
      } else {
        voiceAgent.awaitingInputEl = document.body;
        voiceAgent.awaitingInputSubmit = true;
        voiceSpeak("O que você quer pesquisar?", true);
      }
      return;
    }

    if (
      directSearch &&
      directSearch[1] &&
      !/^(um negocio|algo|uma coisa|no google|ai no google|aqui)$/.test(directSearch[1].trim())
    ) {
      const q = directSearch[1].trim();
      const inputs = findVisibleInputs();
      if (inputs.length > 0 && inputs[0].isSearch) {
        fillAndOptionallySubmit(inputs[0].el, q, true);
      } else {
        ipcSend({ type: "navigate", url: q });
      }
      voiceSpeak(`Pesquisando ${q}.`, true);
      return;
    }

    // 3. Scroll commands (PT-BR & EN)
    if (
      norm.includes("topo") ||
      norm.includes("comeco") ||
      norm.includes("sobe tudo") ||
      norm.includes("scroll to top") ||
      norm === "top"
    ) {
      scrollToEdge("top");
      voiceSpeak("Fui pro topo.", true);
      return;
    }
    if (
      norm.includes("final") ||
      norm.includes("fim") ||
      norm.includes("desce tudo") ||
      norm.includes("scroll to bottom") ||
      norm === "bottom"
    ) {
      scrollToEdge("bottom");
      voiceSpeak("Fui pro final.", true);
      return;
    }
    if (
      norm.includes("desce") ||
      norm.includes("baixo") ||
      norm.includes("scroll down") ||
      norm === "down"
    ) {
      const mult = norm.includes("muito") || norm.includes("mais") ? 0.8 : 0.45;
      scrollByDelta(0, Math.round(window.innerHeight * mult));
      voiceSpeak("Desci a tela.", true);
      return;
    }
    if (
      norm.includes("sobe") ||
      norm.includes("cima") && !norm.includes("clica") && !norm.includes("botao") ||
      norm.includes("scroll up") ||
      norm === "up"
    ) {
      const mult = norm.includes("muito") || norm.includes("mais") ? 0.8 : 0.45;
      scrollByDelta(0, -Math.round(window.innerHeight * mult));
      voiceSpeak("Subi a tela.", true);
      return;
    }

    // 4. Tab & navigation commands
    if (norm.includes("nova aba") || norm.includes("new tab")) {
      ipcSend({ type: "new_tab", url: null, open_cmd: false });
      voiceSpeak("Abri uma nova aba.", true);
      return;
    }
    if (norm.includes("fecha aba") || norm.includes("fechar aba") || norm.includes("close tab")) {
      ipcSend({ type: "close_tab" });
      voiceSpeak("Fechei a aba.", true);
      return;
    }
    if (norm.includes("proxima aba") || norm.includes("next tab")) {
      ipcSend({ type: "next_tab" });
      voiceSpeak("Próxima aba.", true);
      return;
    }
    if (norm.includes("aba anterior") || norm.includes("previous tab") || norm.includes("prev tab")) {
      ipcSend({ type: "prev_tab" });
      voiceSpeak("Aba anterior.", true);
      return;
    }
    if (norm === "volta" || norm === "voltar" || norm === "go back" || norm === "back") {
      ipcSend({ type: "go_back" });
      voiceSpeak("Voltei.", true);
      return;
    }
    if (norm === "recarrega" || norm === "atualiza" || norm === "reload" || norm === "refresh") {
      ipcSend({ type: "reload" });
      voiceSpeak("Recarregando.", true);
      return;
    }

    const openMatch = norm.match(/^(?:abre|abrir|vai para|va para|ir para|open|go to)\s+(.+)$/);
    if (openMatch && openMatch[1]) {
      const dest = openMatch[1].trim();
      ipcSend({ type: "navigate", url: dest });
      voiceSpeak(`Abrindo ${dest}.`, true);
      return;
    }

    // 5. Click commands ("clica em X", "clica no botão X", "clica naquele botão lá em cima")
    const clickMatch = norm.match(
      /(?:clica|clicar|clique|aperta|apertar|seleciona|selecionar|click|press)\b\s*(.*)/
    );
    if (clickMatch || norm.includes("botao") || norm.includes("button")) {
      let targetQuery = (clickMatch ? clickMatch[1] : norm) || "";
      let region = null;
      if (targetQuery.includes("em cima") || targetQuery.includes("topo") || targetQuery.includes("top")) {
        region = "top";
        targetQuery = targetQuery.replace(/\b(la em cima|em cima|no topo|topo|at the top|top)\b/g, " ");
      } else if (
        targetQuery.includes("embaixo") ||
        targetQuery.includes("em baixo") ||
        targetQuery.includes("bottom")
      ) {
        region = "bottom";
        targetQuery = targetQuery.replace(/\b(la embaixo|embaixo|em baixo|bottom)\b/g, " ");
      } else if (targetQuery.includes("esquerda") || targetQuery.includes("left")) {
        region = "left";
        targetQuery = targetQuery.replace(/\b(a esquerda|na esquerda|esquerda|left)\b/g, " ");
      } else if (targetQuery.includes("direita") || targetQuery.includes("right")) {
        region = "right";
        targetQuery = targetQuery.replace(/\b(a direita|na direita|direita|right)\b/g, " ");
      }
      targetQuery = targetQuery
        .replace(
          /\b(no|na|em|on|the|that|this|naquele|naquela|aquele|aquela|nesse|nessa|esse|essa|botao|button|link|aba|menu|icone|ali|aqui|la|o|a|os|as|de|do|da)\b/g,
          " "
        )
        .replace(/\s+/g, " ")
        .trim();

      const cands = findVoiceClickCandidates(targetQuery, region);
      if (cands.length === 0) {
        voiceSpeak(
          targetQuery
            ? `Não achei nenhum botão chamado ${targetQuery} na tela.`
            : "Não achei nenhum botão ali. Pode me dizer o nome dele?",
          true
        );
        return;
      }

      // If single exact strong match with explicit name (no vague region-only request), click right away!
      const best = cands[0];
      const second = cands[1];
      const isClearMatch =
        targetQuery.length >= 2 &&
        best.score >= 90 &&
        (!second || best.score - second.score >= 30);

      if (isClearMatch) {
        showVoiceHighlight(best.rect, `Clicando: "${best.label}"`);
        setTimeout(() => {
          clickVoiceCandidate(best);
          voiceSpeak(`Cliquei em ${best.label}.`, true);
        }, 250);
      } else {
        voiceAgent.pendingCandidates = cands;
        voiceAgent.pendingIdx = 0;
        presentNextCandidate();
      }
      return;
    }

    voiceSpeak(`Ouvi "${raw}", mas não reconheci o comando. Tente descer, subir ou clicar em algum botão.`, true);
  };
