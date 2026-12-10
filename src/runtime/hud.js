  function mountHud() {
    if (hud && hud.host && document.documentElement && document.documentElement.contains(hud.host)) {
      return;
    }
    if (!document.documentElement) return;

    const host = document.createElement("vim-browser-hud");
    const counterZoom = state.pageZoom && state.pageZoom !== 1 ? ` zoom: ${1 / state.pageZoom};` : "";
    host.style.cssText =
      `all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;${counterZoom}`;
    const shadow = host.attachShadow({ mode: "closed" });

    const hudCss = `
        *, *::before, *::after {
          box-sizing: border-box;
          font-family: "Menlo", "DejaVu Sans Mono", "SF Mono", ui-monospace, Monaco, Consolas, monospace;
          -webkit-font-smoothing: antialiased;
          -moz-osx-font-smoothing: grayscale;
        }
        .hud-root {
          font-size: 12px;
          line-height: 1.4;
          color: #e5e7eb;
        }
        .hints-layer {
          display: none;
          position: fixed;
          inset: 0;
          pointer-events: none;
        }
        .find-ring {
          position: fixed;
          display: none;
          pointer-events: none;
          border: 2.5px solid #f97316;
          background: rgba(249, 115, 22, 0.28);
          border-radius: 4px;
          box-shadow: 0 0 0 3px rgba(249, 115, 22, 0.35), 0 0 18px rgba(249, 115, 22, 0.65);
          z-index: 2147483640;
          transition: top 70ms ease-out, left 70ms ease-out, width 70ms ease-out, height 70ms ease-out;
        }
        .find-ring.pulse {
          animation: vim-find-pulse 0.45s ease-out;
        }
        @keyframes vim-find-pulse {
          0% { transform: scale(1.35); box-shadow: 0 0 0 8px rgba(249, 115, 22, 0.55); }
          100% { transform: scale(1); box-shadow: 0 0 0 3px rgba(249, 115, 22, 0.35), 0 0 18px rgba(249, 115, 22, 0.65); }
        }
        .hint-box {
          position: fixed;
          border: 2px solid rgba(56, 189, 248, 0.85);
          background: rgba(56, 189, 248, 0.08);
          border-radius: 3px;
          pointer-events: none;
        }
        .hint-badge {
          position: fixed;
          background: #facc15;
          color: #111827;
          border: 1px solid #a16207;
          border-radius: 3px;
          padding: 2px 6px;
          font-size: var(--hint-font-size, 12px);
          font-weight: 800;
          line-height: 1.2;
          letter-spacing: 0.03em;
          box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
          pointer-events: none;
        }
        .hint-badge-img {
          background: #38bdf8;
          color: #082f49;
          border-color: #0284c7;
        }
        .hint-matched {
          opacity: 0.38;
        }
        .dl-card {
          pointer-events: auto;
          position: fixed;
          top: 14px;
          right: 14px;
          width: 310px;
          background: #0d111a;
          border: 1px solid #233044;
          border-radius: 10px;
          padding: 11px 13px;
          box-shadow: 0 14px 36px rgba(0, 0, 0, 0.6);
          cursor: pointer;
          opacity: 0;
          transform: translateX(24px) scale(0.97);
          transition: opacity 220ms ease, transform 240ms cubic-bezier(0.22, 1, 0.36, 1), border-color 180ms ease;
          display: none;
        }
        .dl-card.show {
          opacity: 1;
          transform: translateX(0) scale(1);
        }
        .dl-card.done {
          border-color: #34d399;
        }
        .dl-card.error {
          border-color: #f87171;
        }
        .dl-top {
          display: flex;
          align-items: center;
          gap: 9px;
        }
        .dl-icon {
          width: 24px;
          height: 24px;
          border-radius: 6px;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 13px;
          font-weight: 700;
          flex-shrink: 0;
          background: #14222c;
          color: #38bdf8;
        }
        .dl-card.done .dl-icon {
          background: #064e3b;
          color: #34d399;
        }
        .dl-card.error .dl-icon {
          background: rgba(248, 113, 113, 0.16);
          color: #f87171;
        }
        .dl-meta {
          flex: 1;
          min-width: 0;
        }
        .dl-title {
          font-size: 12px;
          font-weight: 700;
          color: #f3f4f6;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .dl-sub {
          font-size: 10px;
          color: #94a3b8;
          margin-top: 2px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .dl-bar {
          margin-top: 9px;
          height: 3px;
          border-radius: 999px;
          background: #1b2333;
          overflow: hidden;
        }
        .dl-bar-fill {
          height: 100%;
          width: 40%;
          border-radius: 999px;
          background: linear-gradient(90deg, #34d399, #38bdf8);
        }
        .dl-card.downloading .dl-bar-fill {
          animation: dlSlide 1.1s ease-in-out infinite;
        }
        .dl-card.done .dl-bar-fill {
          width: 100%;
          background: #34d399;
          animation: none;
        }
        .dl-card.error .dl-bar-fill {
          width: 100%;
          background: #f87171;
          animation: none;
        }
        @keyframes dlSlide {
          0% { transform: translateX(-100%); }
          100% { transform: translateX(320%); }
        }
        .scroll-track {
          display: none;
          position: fixed;
          top: 6px;
          right: 3px;
          bottom: 34px;
          width: 4px;
          pointer-events: none;
        }
        .scroll-thumb {
          position: absolute;
          left: 0;
          width: 4px;
          min-height: 28px;
          border-radius: 999px;
          background: rgba(148, 163, 184, 0.38);
          transition: background 120ms ease;
        }
        .scroll-thumb.active {
          background: rgba(52, 211, 153, 0.72);
        }
        .dock {
          position: fixed;
          left: 0;
          right: 0;
          bottom: 0;
          display: flex;
          flex-direction: column;
          pointer-events: none;
        }
        .tab-strip {
          display: none;
          pointer-events: auto;
          align-items: center;
          gap: 4px;
          height: 24px;
          padding: 0 8px;
          background: rgba(11, 13, 18, 0.96);
          border-top: 1px solid #232834;
          overflow-x: auto;
          scrollbar-width: none;
          user-select: none;
        }
        .tab-strip::-webkit-scrollbar { display: none; }
        .tab-item {
          appearance: none;
          border: 1px solid transparent;
          background: transparent;
          color: #9ca3af;
          font: inherit;
          font-size: 11px;
          padding: 2px 8px;
          border-radius: 3px;
          max-width: 210px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          cursor: pointer;
          flex-shrink: 0;
        }
        .tab-item:hover {
          color: #e5e7eb;
          background: rgba(255, 255, 255, 0.06);
        }
        .tab-active {
          color: #f9fafb;
          background: #1f2937;
          border-color: #374151;
          font-weight: 600;
        }
        .bar {
          pointer-events: auto;
          display: flex;
          align-items: center;
          gap: 10px;
          height: 28px;
          padding: 0 10px;
          background: rgba(13, 17, 26, 0.97);
          border-top: 1px solid #1e2636;
          user-select: none;
        }
        .mode {
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.05em;
          padding: 3px 7px;
          border-radius: 3px;
          line-height: 1;
          flex-shrink: 0;
        }
        .mode[data-mode="NORMAL"] { background: #059669; color: #ecfdf5; }
        .mode[data-mode="INSERT"] { background: #b45309; color: #fffbeb; }
        .mode[data-mode="COMMAND"] { background: #0284c7; color: #f0f9ff; }
        .mode[data-mode="HINTS"] { background: #10b981; color: #052e16; }
        .mode[data-mode="FIND"] { background: #0e7490; color: #ecfeff; }
        .mode[data-mode="VISUAL"] { background: #be185d; color: #fdf2f8; }
        .mode[data-mode="INSPECT"] { background: #14b8a6; color: #042f2e; }
        .mode[data-mode="PICKER"] { background: #0284c7; color: #f0f9ff; }
        .mode[data-mode="PASS"] { background: #7c3aed; color: #f5f3ff; }
        .picker-wrap {
          display: none;
          pointer-events: auto;
          position: fixed;
          inset: 0;
          background: rgba(9, 12, 18, 0.62);
          align-items: flex-start;
          justify-content: center;
          padding-top: 10vh;
        }
        .picker-wrap.otp-side {
          background: transparent;
          justify-content: flex-end;
          align-items: flex-start;
          padding: 14px 14px 42px 14px;
        }
        .picker-wrap.otp-side .picker-box {
          width: 360px;
          max-height: 72vh;
        }
        .picker-box {
          width: min(680px, 88vw);
          max-height: 70vh;
          background: #0d111a;
          border: 1px solid #26354d;
          border-radius: 10px;
          display: flex;
          flex-direction: column;
          overflow: hidden;
          box-shadow: 0 20px 56px rgba(0, 0, 0, 0.72);
        }
        .picker-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 10px 14px;
          background: #101521;
          border-bottom: 1px solid #1e2738;
        }
        .picker-title-head {
          font-size: 11px;
          font-weight: 700;
          color: #34d399;
          letter-spacing: 0.05em;
        }
        .picker-count {
          font-size: 11px;
          color: #64748b;
        }
        .picker-input-wrap {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 9px 14px;
          background: #090c12;
          border-bottom: 1px solid #1e2738;
          transition: border-color 100ms ease;
        }
        .picker-input-wrap.active {
          border-bottom-color: #34d399;
        }
        .picker-prefix {
          color: #38bdf8;
          font-weight: 700;
        }
        .picker-input {
          flex: 1;
          background: transparent;
          border: none;
          outline: none;
          color: #f9fafb;
          font: inherit;
          font-size: 13px;
        }
        .picker-list {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          padding: 6px;
        }
        .picker-row {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 7px 10px;
          border-radius: 6px;
          cursor: pointer;
          border: 1px solid transparent;
        }
        .picker-row:hover {
          background: rgba(255, 255, 255, 0.04);
        }
        .picker-row.selected {
          background: rgba(16, 185, 129, 0.16);
          border-color: rgba(52, 211, 153, 0.55);
        }
        .picker-badge {
          font-size: 10px;
          font-weight: 700;
          padding: 2px 6px;
          border-radius: 4px;
          background: #182233;
          color: #93c5fd;
          max-width: 110px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .picker-badge-qm {
          background: #064e3b;
          color: #34d399;
        }
        .picker-badge-folder {
          background: #1c2538;
          color: #fbbf24;
          border: 1px solid rgba(251, 191, 36, 0.3);
        }
        .picker-badge-hist {
          background: #16222c;
          color: #38bdf8;
        }
        .picker-meta {
          flex: 1;
          min-width: 0;
        }
        .picker-title {
          font-size: 12px;
          color: #f3f4f6;
          font-weight: 500;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .picker-url {
          font-size: 10px;
          color: #64748b;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          margin-top: 1px;
        }
        .picker-empty {
          padding: 20px 14px;
          text-align: center;
          color: #64748b;
          font-size: 12px;
        }
        .picker-foot {
          display: flex;
          justify-content: space-between;
          padding: 7px 14px;
          background: #101521;
          border-top: 1px solid #1e2738;
          font-size: 10px;
          color: #64748b;
        }
        .picker-foot kbd {
          color: #34d399;
          font-family: inherit;
          font-weight: 600;
        }
        .op-create-form {
          display: none;
          flex-direction: column;
          gap: 10px;
          padding: 14px;
          background: #0d121d;
        }
        .op-create-form.open {
          display: flex;
        }
        .op-field {
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        .op-field label {
          font-size: 10px;
          font-weight: 600;
          letter-spacing: 0.06em;
          text-transform: uppercase;
          color: #94a3b8;
        }
        .op-field input {
          width: 100%;
          box-sizing: border-box;
          background: #141b2a;
          border: 1px solid #263248;
          border-radius: 6px;
          padding: 7px 10px;
          color: #e2e8f0;
          font-family: inherit;
          font-size: 12px;
          outline: none;
        }
        .op-field input:focus {
          border-color: #34d399;
        }
        .op-pw-row {
          display: flex;
          gap: 6px;
        }
        .op-pw-row input {
          flex: 1;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        .op-btn {
          background: #1b2436;
          border: 1px solid #2a3750;
          border-radius: 6px;
          color: #e2e8f0;
          padding: 6px 10px;
          font-family: inherit;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
          white-space: nowrap;
        }
        .op-btn:hover {
          border-color: #34d399;
          color: #34d399;
        }
        .op-btn-primary {
          background: #10b981;
          border-color: #10b981;
          color: #061410;
        }
        .op-btn-primary:hover {
          background: #34d399;
          border-color: #34d399;
          color: #061410;
        }
        .op-actions {
          display: flex;
          justify-content: flex-end;
          gap: 8px;
          margin-top: 4px;
        }
        .tab-count {
          display: none;
          color: #34d399;
          font-size: 11px;
          font-weight: 600;
          flex-shrink: 0;
        }
        .url {
          flex: 1;
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          color: #94a3b8;
        }
        .cmd-wrap {
          display: none;
          flex: 1;
          align-items: center;
          gap: 4px;
          min-width: 0;
        }
        .cmd-prefix {
          color: #34d399;
          font-weight: 700;
        }
        .cmd-prefix[data-mode="FIND"] {
          color: #38bdf8;
        }
        .cmd-input {
          flex: 1;
          min-width: 0;
          background: transparent;
          border: none;
          outline: none;
          color: #f9fafb;
          caret-color: #34d399;
          font: inherit;
          padding: 0;
        }
        .cmd-input[data-vim-mode="NORMAL"] {
          caret-color: transparent;
        }
        .cmd-input[data-vim-mode="NORMAL"]::selection {
          background: #34d399;
          color: #090c12;
        }
        .toast {
          display: none;
          color: #34d399;
          max-width: 42vw;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .toast[data-error="true"] {
          color: #f87171;
        }
        .find-count {
          display: none;
          color: #22d3ee;
          font-size: 11px;
          flex-shrink: 0;
        }
        .keys {
          color: #fbbf24;
          min-width: 24px;
          text-align: right;
          flex-shrink: 0;
        }
        .scroll {
          color: #9ca3af;
          min-width: 36px;
          text-align: right;
          flex-shrink: 0;
        }
        .help {
          display: none;
          flex-direction: column;
          pointer-events: auto;
          position: fixed;
          right: 14px;
          bottom: 42px;
          width: 520px;
          max-height: 75vh;
          background: #0d111a;
          border: 1px solid #233044;
          border-radius: 8px;
          color: #e5e7eb;
          box-shadow: 0 16px 42px rgba(0, 0, 0, 0.72);
          overflow: hidden;
        }
        .help-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 12px 16px 8px 16px;
          border-bottom: 1px solid #1b2333;
          flex-shrink: 0;
        }
        .help h3 {
          margin: 0;
          font-size: 12px;
          font-weight: 700;
          color: #34d399;
          letter-spacing: 0.05em;
        }
        .help-hint {
          font-size: 10px;
          color: #64748b;
        }
        .help-body {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          padding: 10px 16px;
        }
        .help table {
          width: 100%;
          border-collapse: collapse;
          font-size: 12px;
          line-height: 1.5;
        }
        .help td {
          padding: 4px 0;
          vertical-align: top;
        }
        .help td:first-child {
          width: 172px;
          padding-right: 18px;
          color: #38bdf8;
          font-weight: 600;
          white-space: nowrap;
        }
        .help td:last-child {
          color: #d1d5db;
        }
        .help-empty {
          display: none;
          padding: 14px 0;
          text-align: center;
          color: #64748b;
          font-size: 11px;
        }
        .help-search-wrap {
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 8px 12px;
          background: #090c12;
          border-top: 1px solid #1e2738;
          flex-shrink: 0;
        }
        .help-search-prefix {
          color: #34d399;
          font-weight: 700;
        }
        .help-search {
          flex: 1;
          background: transparent;
          border: none;
          outline: none;
          color: #f9fafb;
          font: inherit;
          font-size: 12px;
        }
        .hud-root[data-theme="light"] {
          color: #0f172a;
        }
        .hud-root[data-theme="light"] .bar {
          background: rgba(241, 245, 249, 0.97);
          border-top-color: #cbd5e1;
        }
        .hud-root[data-theme="light"] .url,
        .hud-root[data-theme="light"] .scroll {
          color: #475569;
        }
        .hud-root[data-theme="light"] .cmd-input,
        .hud-root[data-theme="light"] .help-search,
        .hud-root[data-theme="light"] .picker-input {
          color: #0f172a;
        }
        .hud-root[data-theme="light"] .help,
        .hud-root[data-theme="light"] .picker-box,
        .hud-root[data-theme="light"] .dl-card {
          background: #ffffff;
          border-color: #cbd5e1;
          color: #0f172a;
        }
        .hud-root[data-theme="light"] .help-head,
        .hud-root[data-theme="light"] .picker-head,
        .hud-root[data-theme="light"] .picker-foot,
        .hud-root[data-theme="light"] .help-search-wrap,
        .hud-root[data-theme="light"] .picker-input-wrap {
          background: #f1f5f9;
          border-color: #e2e8f0;
        }
        .hud-root[data-theme="light"] .help td:first-child { color: #0284c7; }
        .hud-root[data-theme="light"] .help td:last-child,
        .hud-root[data-theme="light"] .picker-title,
        .hud-root[data-theme="light"] .dl-title { color: #0f172a; }
        .hud-root[data-theme="light"] .help h3,
        .hud-root[data-theme="light"] .picker-title-head,
        .hud-root[data-theme="light"] .tab-count { color: #059669; }
        .cmd-suggest {
          display: none;
          flex-direction: column;
          background: rgba(13, 17, 26, 0.98);
          border-top: 1px solid #1f2937;
          max-height: 276px;
          overflow-y: auto;
          pointer-events: auto;
        }
        .cmd-sug-row {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 5px 12px;
          border-left: 2px solid transparent;
          cursor: pointer;
          font-size: 11px;
        }
        .cmd-sug-row:hover { background: rgba(56, 189, 248, 0.08); }
        .cmd-sug-row.selected {
          background: rgba(52, 211, 153, 0.14);
          border-left-color: #34d399;
        }
        .cmd-sug-badge {
          flex: 0 0 auto;
          min-width: 24px;
          text-align: center;
          padding: 1px 4px;
          border-radius: 3px;
          font-size: 10px;
          font-weight: 700;
        }
        .cmd-sug-badge.qm { background: rgba(52, 211, 153, 0.18); color: #34d399; }
        .cmd-sug-badge.bm { background: rgba(251, 191, 36, 0.18); color: #fbbf24; }
        .cmd-sug-badge.hist { background: rgba(56, 189, 248, 0.16); color: #38bdf8; }
        .cmd-sug-title {
          flex: 0 1 42%;
          color: #e5e7eb;
          font-weight: 600;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .cmd-sug-url {
          flex: 1;
          color: #64748b;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .cmd-sug-row.selected .cmd-sug-url { color: #94a3b8; }
        .cmd-sug-foot {
          padding: 3px 12px;
          font-size: 10px;
          color: #64748b;
          border-top: 1px solid #161d2b;
          background: rgba(9, 12, 18, 0.96);
          display: flex;
          justify-content: space-between;
        }
        .hud-root[data-theme="light"] .cmd-suggest {
          background: rgba(255, 255, 255, 0.98);
          border-top-color: #cbd5e1;
        }
        .hud-root[data-theme="light"] .cmd-sug-row.selected {
          background: rgba(5, 150, 105, 0.12);
          border-left-color: #059669;
        }
        .hud-root[data-theme="light"] .cmd-sug-title { color: #0f172a; }
        .hud-root[data-theme="light"] .cmd-sug-url { color: #64748b; }
        .hud-root[data-theme="light"] .cmd-sug-foot {
          background: #f1f5f9;
          border-top-color: #e2e8f0;
          color: #64748b;
        }
        .voice-pill {
          display: none;
          position: fixed;
          left: 50%;
          bottom: 42px;
          transform: translateX(-50%);
          align-items: center;
          gap: 10px;
          padding: 8px 14px;
          border-radius: 999px;
          background: rgba(13, 17, 26, 0.96);
          border: 1px solid #34d399;
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55);
          color: #e5e7eb;
          font-size: 11px;
          pointer-events: auto;
          z-index: 2147483647;
        }
        .voice-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #f43f5e;
          box-shadow: 0 0 8px #f43f5e;
        }
        .voice-bars {
          display: inline-flex;
          align-items: center;
          gap: 2px;
          height: 18px;
        }
        .voice-bars span {
          width: 3px;
          height: 4px;
          border-radius: 2px;
          background: #34d399;
          transition: height 75ms ease-out;
        }
        .voice-timer { color: #38bdf8; font-weight: 700; min-width: 32px; }
        .voice-status { color: #cbd5e1; white-space: nowrap; }
        .hud-root[data-theme="light"] .voice-pill {
          background: rgba(255, 255, 255, 0.98);
          border-color: #059669;
          color: #0f172a;
        }
        .hud-root[data-theme="light"] .voice-status { color: #334155; }
        .load-bar {
          position: fixed;
          top: 0;
          left: 0;
          width: 100%;
          height: 2.5px;
          pointer-events: none;
          opacity: 0;
          overflow: hidden;
          background: rgba(52, 211, 153, 0.12);
          transition: opacity 220ms ease;
          z-index: 2147483647;
        }
        .load-bar.active { opacity: 1; }
        .load-bar.done { opacity: 0; }
        .load-bar-fill {
          position: absolute;
          top: 0;
          left: -40%;
          width: 45%;
          height: 100%;
          background: linear-gradient(90deg, transparent, #34d399 40%, #38bdf8 80%, transparent);
          box-shadow: 0 0 10px rgba(52, 211, 153, 0.7);
          animation: vim-load-slide 1.05s cubic-bezier(0.4, 0, 0.2, 1) infinite;
        }
        .load-bar.done .load-bar-fill {
          left: 0;
          width: 100%;
          animation: none;
          background: #34d399;
        }
        @keyframes vim-load-slide {
          0% { left: -45%; }
          100% { left: 105%; }
        }
        .load-spin {
          display: none;
          flex: 0 0 auto;
          width: 10px;
          height: 10px;
          border: 1.5px solid rgba(52, 211, 153, 0.25);
          border-top-color: #34d399;
          border-right-color: #38bdf8;
          border-radius: 50%;
          animation: vim-spin 0.7s linear infinite;
        }
        @keyframes vim-spin {
          to { transform: rotate(360deg); }
        }
    `;
    // Use Constructable Stylesheets (adoptedStyleSheets) so strict `style-src` CSPs
    // (e.g. Slack, Stripe, banking apps) can never block our HUD styles.
    let adopted = false;
    try {
      if (typeof CSSStyleSheet === "function" && "adoptedStyleSheets" in shadow) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(hudCss);
        shadow.adoptedStyleSheets = [sheet];
        adopted = true;
      }
    } catch (_) {}
    if (!adopted) {
      const hudStyle = document.createElement("style");
      hudStyle.textContent = hudCss;
      shadow.appendChild(hudStyle);
    }

    // Build HUD DOM via createElement (zero innerHTML) so strict Trusted Types CSPs
    // like accounts.google.com / Gmail / Docs can never block the status bar or overlays.
    const h = (tag, attrs, ...children) => {
      const node = document.createElement(tag);
      if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
          if (k === "class") node.className = v;
          else if (k === "id") node.id = v;
          else node.setAttribute(k, v);
        }
      }
      for (const ch of children) {
        if (ch == null) continue;
        node.appendChild(typeof ch === "string" ? document.createTextNode(ch) : ch);
      }
      return node;
    };

    const helpRows = [
      ["f / F / gf", "Hint click / open link in new tab / hover element (reveals Slack/hover menus)"],
      ["yi / si / I / yI", "Copy / download (save) / open image / copy image URL"],
      ["gd / :downloads", "Open Downloads manager (~/Downloads)"],
      ["g1 / Ctrl+1 / :1p", "1Password autofill modal (Enter fill · Shift+Enter login)"],
      ["gl / Ctrl+3 / g3", "Passwords quick-fill modal / open Passwords Vault (:pass)"],
      ["go / Ctrl+2", "2FA Quick-Fill side modal (Enter fill · Shift+Enter submit)"],
      ["g2 / gq / :otp", "Open OTP Vault / scan QR code on page to add 2FA"],
      ["yl / yy", "Copy link URL / copy current page URL"],
      ["yt / yv", "Hint: copy text block / pick text to start VISUAL mode"],
      ["Ctrl-h / Ctrl-l", "Focus left tab sidebar / back to page"],
      ["Ctrl-j / Ctrl-k", "Focus bottom Inspector / back up to page"],
      ["Ctrl-b / :sb", "Toggle left tab sidebar"],
      ["< / > / =", "Resize sidebar or Inspector (shrink / grow / reset)"],
      ["gm / :stats", "Open System Monitor (RAM/CPU per tab)"],
      ["g, / Cmd+, / :config", "Open Settings (theme, ad blocker, notifications, Chrome import)"],
      [":adblock", "Toggle native WebKit Ad & Tracker Blocker ON/OFF"],
      ["b / B / gh", "Bookmarks picker / bookmark page / history picker"],
      ["m<k> / '<k> / \"<k>", "Set quickmark / jump / jump in new tab"],
      [":import-chrome", "Import bookmarks from Google Chrome"],
      ["gD / :net / :con", "Open Inspector (or directly Network/Console)"],
      ["gP / :pick", "Inspect any element via hints"],
      ["t / x / X / gp", "New / close / reopen / pin tab (p in sidebar)"],
      ["J / K (gt/gT)", "Next (down) / prev (up) tab (in sidebar: reorder)"],
      ["/  n  N", "Find in page / next / prev match"],
      ["v / V", "Visual mode (h/j/k/l/w/b/$/0/o, y=copy)"],
      ["j / k / h / l / gs", "Scroll (count: 5j) · gs cycles scrollable panes (main/sidebar/modal)"],
      ["d / u / gg / G", "Half-page down/up / top / bottom"],
      ["zi / zo / zz", "Zoom in / zoom out / reset zoom (also Cmd+/-/0)"],
      ["H / Ctrl-o", "History back (also Cmd+[)"],
      ["L / Ctrl-i", "History forward (also Cmd+])"],
      ["r / o / O / :", "Reload / open / edit URL / command bar"],
      ["Space / ← / →", "Video play/pause / seek ±5s (Shift: ±15s)"],
      ["M / [ / ] / \\", "Video mute / speed -0.25x / +0.25x / 1x"],
      ["gv / gV / i", "Video fullscreen / PiP / PASS mode (all keys to site)"],
      ["gi / Esc / ?", "Focus input / NORMAL mode / toggle help"],
      ["Ctrl+Space / :voice", "Offline Voice Dictation (PT-BR & EN) into any input/Slack/Gmail"],
    ];

    const hudRoot = h(
      "div",
      { class: "hud-root", id: "hudRoot" },
      h("div", { class: "load-bar", id: "loadBar" }, h("div", { class: "load-bar-fill" })),
      h("div", { class: "hints-layer", id: "hintsLayer" }),
      h("div", { class: "find-ring", id: "findRing" }),
      h(
        "div",
        { class: "scroll-track", id: "scrollTrack" },
        h("div", { class: "scroll-thumb", id: "scrollThumb" })
      ),
      h(
        "div",
        { class: "dl-card", id: "dlCard", title: "Open Downloads (gd)" },
        h(
          "div",
          { class: "dl-top" },
          h("div", { class: "dl-icon", id: "dlIcon" }, "↓"),
          h(
            "div",
            { class: "dl-meta" },
            h("div", { class: "dl-title", id: "dlTitle" }, "Downloading..."),
            h("div", { class: "dl-sub", id: "dlSub" }, "Saving to ~/Downloads · gd to view")
          )
        ),
        h("div", { class: "dl-bar" }, h("div", { class: "dl-bar-fill" }))
      ),
      h(
        "div",
        { class: "picker-wrap", id: "pickerWrap" },
        h(
          "div",
          { class: "picker-box" },
          h(
            "div",
            { class: "picker-head" },
            h("span", { class: "picker-title-head", id: "pickerTitle" }, "BOOKMARKS"),
            h("span", { class: "picker-count", id: "pickerCount" }, "0 items")
          ),
          h(
            "div",
            { class: "picker-input-wrap", id: "pickerInputWrap" },
            h("span", { class: "picker-prefix", id: "pickerPrefix" }, "/"),
            h("input", {
              class: "picker-input",
              id: "pickerInput",
              type: "text",
              spellcheck: "false",
              autocomplete: "off",
            })
          ),
          h("div", { class: "picker-list", id: "pickerList" }),
          h(
            "div",
            { class: "op-create-form", id: "opCreateForm" },
            h(
              "div",
              { class: "op-field" },
              h("label", { for: "opNewTitle" }, "Title"),
              h("input", { id: "opNewTitle", type: "text", spellcheck: "false", autocomplete: "off", placeholder: "e.g. GitHub" })
            ),
            h(
              "div",
              { class: "op-field" },
              h("label", { for: "opNewUrl" }, "Website URL"),
              h("input", { id: "opNewUrl", type: "text", spellcheck: "false", autocomplete: "off", placeholder: "https://..." })
            ),
            h(
              "div",
              { class: "op-field" },
              h("label", { for: "opNewUser" }, "Username / Email"),
              h("input", { id: "opNewUser", type: "text", spellcheck: "false", autocomplete: "off", placeholder: "you@example.com" })
            ),
            h(
              "div",
              { class: "op-field" },
              h("label", { for: "opNewPass" }, "Password"),
              h(
                "div",
                { class: "op-pw-row" },
                h("input", { id: "opNewPass", type: "text", spellcheck: "false", autocomplete: "off", placeholder: "Strong password" }),
                h("button", { class: "op-btn", id: "opGenBtn", type: "button" }, "⚡ Generate"),
                h("button", { class: "op-btn", id: "opCopyBtn", type: "button" }, "Copy")
              )
            ),
            h(
              "div",
              { class: "op-actions" },
              h("button", { class: "op-btn", id: "opCancelBtn", type: "button" }, "Cancel (Esc)"),
              h("button", { class: "op-btn op-btn-primary", id: "opSaveBtn", type: "button" }, "Save to 1Password & Fill")
            )
          ),
          h(
            "div",
            { class: "picker-foot" },
            h(
              "span",
              null,
              h("kbd", null, "j/k"),
              " move · ",
              h("kbd", null, "l/Enter"),
              " open · ",
              h("kbd", null, "h"),
              " back · ",
              h("kbd", null, "o"),
              " new tab · ",
              h("kbd", null, "dd"),
              " del"
            ),
            h(
              "span",
              null,
              h("kbd", null, "/"),
              " dir · ",
              h("kbd", null, "S"),
              " all · ",
              h("kbd", null, "q/Esc"),
              " close"
            )
          )
        )
      ),
      h(
        "div",
        { class: "help", id: "help" },
        h(
          "div",
          { class: "help-head" },
          h("h3", null, "VIM-BROWSER — KEYBINDINGS"),
          h("span", { class: "help-hint" }, "/ search · Esc close")
        ),
        h(
          "div",
          { class: "help-body", id: "helpBody" },
          h(
            "table",
            { id: "helpTable" },
            ...helpRows.map(([k, d]) => h("tr", null, h("td", null, k), h("td", null, d)))
          ),
          h("div", { class: "help-empty", id: "helpEmpty" }, "No matching keybindings")
        ),
        h(
          "div",
          { class: "help-search-wrap" },
          h("span", { class: "help-search-prefix" }, "/"),
          h("input", {
            class: "help-search",
            id: "helpSearch",
            type: "text",
            placeholder: "Press / to search commands...",
            spellcheck: "false",
            autocomplete: "off",
          })
        )
      ),
      h(
        "div",
        { class: "voice-pill", id: "voicePill" },
        h("span", { class: "voice-dot" }),
        h(
          "div",
          { class: "voice-bars", id: "voiceBars" },
          h("span"),
          h("span"),
          h("span"),
          h("span"),
          h("span"),
          h("span"),
          h("span")
        ),
        h("span", { class: "voice-timer", id: "voiceTimer" }, "0:00"),
        h("span", { class: "voice-status", id: "voiceStatus" }, "Listening (PT/EN)...")
      ),
      h(
        "div",
        { class: "dock", id: "dock" },
        h("div", { class: "cmd-suggest", id: "cmdSuggest" }),
        h("div", { class: "tab-strip", id: "tabStrip" }),
        h(
          "div",
          { class: "bar" },
          h("span", { class: "mode", id: "mode", "data-mode": "NORMAL" }, "NORMAL"),
          h("span", { class: "tab-count", id: "tabCount" }),
          h("span", { class: "load-spin", id: "loadSpin", title: "Loading..." }),
          h("span", { class: "url", id: "url" }),
          h(
            "div",
            { class: "cmd-wrap", id: "cmdWrap" },
            h("span", { class: "cmd-prefix", id: "cmdPrefix" }, ":"),
            h("input", {
              class: "cmd-input",
              id: "cmdInput",
              type: "text",
              spellcheck: "false",
              autocomplete: "off",
            })
          ),
          h("span", { class: "toast", id: "toast" }),
          h("span", { class: "find-count", id: "findCount" }),
          h("span", { class: "keys", id: "keys" }),
          h("span", { class: "scroll", id: "scroll" }, "TOP")
        )
      )
    );
    shadow.appendChild(hudRoot);
    // Belt-and-suspenders CSSOM display:none so hidden overlays can never leak even if CSP blocks <style>.
    // `.dock` stays hidden unless COMMAND (:) or FIND (/) is open because the native 28px statusbar WebView
    // permanently renders mode/URL/toast/scroll below the page viewport (zero overlap on any site!).
    for (const hid of ["dock", "hintsLayer", "findRing", "scrollTrack", "dlCard", "pickerWrap", "help", "voicePill", "cmdSuggest", "cmdWrap"]) {
      const el = shadow.getElementById(hid);
      if (el) el.style.display = "none";
    }

    const dlCard = shadow.getElementById("dlCard");
    dlCard.addEventListener("click", () => {
      ipcSend({ type: "open_downloads" });
    });

    const pickerWrap = shadow.getElementById("pickerWrap");
    const pickerInputWrap = shadow.getElementById("pickerInputWrap");
    const pickerInput = shadow.getElementById("pickerInput");
    const opCreateForm = shadow.getElementById("opCreateForm");
    const opNewTitle = shadow.getElementById("opNewTitle");
    const opNewUrl = shadow.getElementById("opNewUrl");
    const opNewUser = shadow.getElementById("opNewUser");
    const opNewPass = shadow.getElementById("opNewPass");
    const opGenBtn = shadow.getElementById("opGenBtn");
    const opCopyBtn = shadow.getElementById("opCopyBtn");
    const opCancelBtn = shadow.getElementById("opCancelBtn");
    const opSaveBtn = shadow.getElementById("opSaveBtn");

    if (opGenBtn) {
      opGenBtn.addEventListener("click", () => {
        if (opNewPass) {
          opNewPass.value = generateStrongPasswordClient(20);
          opNewPass.focus();
          opNewPass.select();
        }
      });
    }
    if (opCopyBtn) {
      opCopyBtn.addEventListener("click", () => {
        const val = opNewPass ? opNewPass.value : "";
        if (val) {
          ipcSend({ type: "copy_text", text: val });
          showToast("Password copied to clipboard", false);
        }
      });
    }
    if (opCancelBtn) {
      opCancelBtn.addEventListener("click", () => closeOpCreateForm());
    }
    if (opSaveBtn) {
      opSaveBtn.addEventListener("click", () => submitOpCreateForm());
    }
    if (opCreateForm) {
      opCreateForm.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          closeOpCreateForm();
        } else if (e.key === "Enter" && e.target && e.target.tagName === "INPUT") {
          e.preventDefault();
          submitOpCreateForm();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "g") {
          e.preventDefault();
          if (opNewPass) {
            opNewPass.value = generateStrongPasswordClient(20);
          }
        }
      });
    }
    pickerWrap.addEventListener("click", (e) => {
      if (e.target === pickerWrap) closeLibraryPicker();
    });
    pickerInput.addEventListener("focus", () => {
      if (state.picker) {
        state.picker.searching = true;
        renderPicker();
      }
    });
    pickerInput.addEventListener("blur", () => {
      if (state.picker) {
        state.picker.searching = false;
        renderPicker();
      }
    });
    pickerInput.addEventListener("input", () => {
      if (!state.picker) return;
      state.picker.query = pickerInput.value;
      state.picker.cursor = 0;
      refreshPickerVisible();
    });
    pickerInput.addEventListener("keydown", (e) => {
      e.stopImmediatePropagation();
      if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
        e.preventDefault();
        if (state.picker) {
          state.picker.searching = false;
          pickerInput.blur();
          renderPicker();
        }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        if (state.picker) {
          state.picker.searching = false;
          pickerInput.blur();
          renderPicker();
        }
        return;
      }
      if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
        e.preventDefault();
        if (state.picker && state.picker.visible.length > 0) {
          state.picker.cursor = (state.picker.cursor + 1) % state.picker.visible.length;
          renderPicker();
        }
        return;
      }
      if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
        e.preventDefault();
        if (state.picker && state.picker.visible.length > 0) {
          state.picker.cursor =
            (state.picker.cursor - 1 + state.picker.visible.length) % state.picker.visible.length;
          renderPicker();
        }
      }
    });

    const helpSearch = shadow.getElementById("helpSearch");
    helpSearch.addEventListener("input", () => {
      filterHelpRows(helpSearch.value);
    });
    helpSearch.addEventListener("keydown", (e) => {
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
        e.preventDefault();
        if (helpSearch.value) {
          helpSearch.value = "";
          filterHelpRows("");
          helpSearch.blur();
        } else {
          helpSearch.blur();
          toggleHelp(false);
        }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        helpSearch.blur();
      }
    });

    const cmdInput = shadow.getElementById("cmdInput");

    cmdInput.addEventListener("blur", () => {
      if (state.mode !== MODES.COMMAND && state.mode !== MODES.FIND) return;
      // Guard against pages (like DuckDuckGo) auto-focusing their search input right after
      // a new tab opens `:open `. Reclaim focus briefly; otherwise close the prompt cleanly.
      if (Date.now() - (state.promptOpenedAt || 0) < 600) {
        setTimeout(() => {
          if (state.mode === MODES.COMMAND || state.mode === MODES.FIND) {
            cmdInput.focus();
            const len = cmdInput.value.length;
            cmdInput.setSelectionRange(len, len);
          }
        }, 0);
        return;
      }
      closePromptBar();
    });

    const parseOpenCommand = (raw) => {
      const m = raw.match(/^\s*(open|o|tabopen|tabnew|tn|t)\s+(.*)$/i);
      if (!m) return null;
      const cmd = m[1].toLowerCase();
      return {
        cmd,
        isNewTab: cmd === "tabopen" || cmd === "tabnew" || cmd === "tn" || cmd === "t",
        query: m[2].trim().toLowerCase(),
      };
    };

    const renderCmdSuggestions = () => {
      if (!hud || !hud.cmdSuggest) return;
      const { filtered, cursor } = state.cmdSuggestions;
      hud.cmdSuggest.replaceChildren();
      if (state.mode !== MODES.COMMAND || filtered.length === 0) {
        hud.cmdSuggest.style.display = "none";
        return;
      }
      hud.cmdSuggest.style.display = "flex";
      const parsed = parseOpenCommand(cmdInput.value);
      const isNewTab = parsed ? parsed.isNewTab : false;

      filtered.forEach((item, idx) => {
        const row = document.createElement("div");
        row.className = idx === cursor ? "cmd-sug-row selected" : "cmd-sug-row";
        const badge = document.createElement("span");
        badge.className = `cmd-sug-badge ${item.kind}`;
        badge.textContent =
          item.kind === "qm" ? `'${item.key || ""}` : item.kind === "bm" ? "★" : "↺";
        const title = document.createElement("span");
        title.className = "cmd-sug-title";
        title.textContent = item.title || item.url;
        const url = document.createElement("span");
        url.className = "cmd-sug-url";
        url.textContent = item.url;
        row.appendChild(badge);
        row.appendChild(title);
        row.appendChild(url);
        row.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          closePromptBar();
          if (isNewTab) ipcSend({ type: "new_tab", url: item.url });
          else ipcSend({ type: "navigate", url: item.url });
        });
        hud.cmdSuggest.appendChild(row);
        if (idx === cursor && typeof row.scrollIntoView === "function") {
          row.scrollIntoView({ block: "nearest" });
        }
      });

      const foot = document.createElement("div");
      foot.className = "cmd-sug-foot";
      const left = document.createElement("span");
      left.textContent =
        cmdVimMode === "NORMAL"
          ? "NORMAL · j/k move · Enter open · o new tab · i edit · Esc close"
          : "Tab/↑↓ or Esc → j/k move · Enter open · ★ bookmark · 'k quickmark · ↺ history";
      const right = document.createElement("span");
      right.textContent = `${filtered.length} match${filtered.length === 1 ? "" : "es"}`;
      foot.appendChild(left);
      foot.appendChild(right);
      hud.cmdSuggest.appendChild(foot);
    };

    updateCmdSuggestions = () => {
      if (state.mode !== MODES.COMMAND) {
        state.cmdSuggestions.filtered = [];
        state.cmdSuggestions.cursor = -1;
        renderCmdSuggestions();
        return;
      }
      const parsed = parseOpenCommand(cmdInput.value);
      if (!parsed) {
        state.cmdSuggestions.filtered = [];
        state.cmdSuggestions.cursor = -1;
        renderCmdSuggestions();
        return;
      }
      const q = parsed.query;
      const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
      const scored = [];
      for (const item of state.cmdSuggestions.all) {
        const titleL = (item.title || "").toLowerCase();
        const urlL = (item.url || "").toLowerCase();
        const hay = `${item.key || ""} ${titleL} ${urlL}`;
        if (tokens.length > 0 && !tokens.every((t) => hay.includes(t))) continue;
        let score = 0;
        if (item.kind === "qm") score += 40;
        else if (item.kind === "bm") score += 25;
        if (q) {
          if (urlL.includes(`://${q}`) || urlL.includes(`://www.${q}`)) score += 80;
          else if (titleL.startsWith(q)) score += 60;
          else if (titleL.includes(q)) score += 30;
          else if (urlL.includes(q)) score += 20;
        }
        score += Math.min(20, item.visits || 0);
        scored.push({ item, score });
      }
      scored.sort((a, b) => b.score - a.score);
      state.cmdSuggestions.filtered = scored.slice(0, 9).map((s) => s.item);
      state.cmdSuggestions.cursor = -1;
      renderCmdSuggestions();
    };

    const moveCmdSuggestion = (delta) => {
      const list = state.cmdSuggestions.filtered;
      if (list.length === 0) return false;
      if (state.cmdSuggestions.cursor === -1) {
        state.cmdSuggestions.cursor = delta > 0 ? 0 : list.length - 1;
      } else {
        state.cmdSuggestions.cursor =
          (state.cmdSuggestions.cursor + delta + list.length) % list.length;
      }
      renderCmdSuggestions();
      return true;
    };

    const openSelectedSuggestion = (forceNewTab) => {
      const { filtered, cursor } = state.cmdSuggestions;
      if (cursor < 0 || cursor >= filtered.length) return false;
      const item = filtered[cursor];
      const parsed = parseOpenCommand(cmdInput.value);
      const newTab = forceNewTab || (parsed ? parsed.isNewTab : false);
      closePromptBar();
      if (newTab) ipcSend({ type: "new_tab", url: item.url });
      else ipcSend({ type: "navigate", url: item.url });
      return true;
    };

    cmdInput.addEventListener("input", () => {
      if (state.mode === MODES.FIND) {
        runFind(cmdInput.value, true);
      } else if (state.mode === MODES.COMMAND) {
        updateCmdSuggestions();
      }
    });

    let cmdVimMode = "INSERT";
    let cmdPending = "";

    const syncCmdBlock = (pos) => {
      const clamped = Math.max(0, Math.min(cmdInput.value.length, pos));
      if (cmdVimMode === "NORMAL") {
        if (clamped < cmdInput.value.length) cmdInput.setSelectionRange(clamped, clamped + 1);
        else if (clamped > 0) cmdInput.setSelectionRange(clamped - 1, clamped);
        else cmdInput.setSelectionRange(clamped, clamped);
      } else {
        cmdInput.setSelectionRange(clamped, clamped);
      }
    };

    const setCmdVimMode = (next) => {
      cmdVimMode = next;
      cmdPending = "";
      cmdInput.dataset.vimMode = next;
      syncCmdBlock(cmdInput.selectionStart || 0);
      if (
        next === "NORMAL" &&
        state.mode === MODES.COMMAND &&
        state.cmdSuggestions.filtered.length > 0 &&
        state.cmdSuggestions.cursor === -1
      ) {
        state.cmdSuggestions.cursor = 0;
      }
      renderCmdSuggestions();
    };

    cmdInput.addEventListener("focus", () => setCmdVimMode("INSERT"));

    cmdInput.addEventListener("keydown", (e) => {
      e.stopImmediatePropagation();

      if (cmdVimMode === "NORMAL") {
        if (e.metaKey || e.altKey) return;
        if (e.ctrlKey) {
          if (e.key === "n" && moveCmdSuggestion(1)) { e.preventDefault(); return; }
          if (e.key === "p" && moveCmdSuggestion(-1)) { e.preventDefault(); return; }
          return;
        }
        const key = e.key;
        if (key === "Shift") return;
        e.preventDefault();
        const val = cmdInput.value;
        const pos = cmdInput.selectionStart || 0;

        if (cmdPending === "d" && key === "d") {
          cmdPending = "";
          cmdInput.value = "";
          syncCmdBlock(0);
          updateCmdSuggestions();
          return;
        }
        cmdPending = "";
        if (key === "d") { cmdPending = "d"; return; }

        switch (key) {
          case "j": case "ArrowDown":
            moveCmdSuggestion(1);
            return;
          case "k": case "ArrowUp":
            moveCmdSuggestion(-1);
            return;
          case "g":
            if (state.cmdSuggestions.filtered.length > 0) {
              state.cmdSuggestions.cursor = 0;
              renderCmdSuggestions();
            }
            return;
          case "G":
            if (state.cmdSuggestions.filtered.length > 0) {
              state.cmdSuggestions.cursor = state.cmdSuggestions.filtered.length - 1;
              renderCmdSuggestions();
            }
            return;
          case "o":
            if (openSelectedSuggestion(true)) return;
            return;
          case "i": setCmdVimMode("INSERT"); syncCmdBlock(pos); return;
          case "a": setCmdVimMode("INSERT"); syncCmdBlock(pos + 1); return;
          case "I": setCmdVimMode("INSERT"); syncCmdBlock(0); return;
          case "A": setCmdVimMode("INSERT"); syncCmdBlock(val.length); return;
          case "h": case "ArrowLeft": syncCmdBlock(pos - 1); return;
          case "l": case "ArrowRight": syncCmdBlock(pos + 1); return;
          case "w": {
            const m = val.slice(pos).match(/^\S*\s+/);
            syncCmdBlock(m ? pos + m[0].length : val.length);
            return;
          }
          case "b": {
            const m = val.slice(0, pos).match(/\S+\s*$/);
            syncCmdBlock(m ? pos - m[0].length : 0);
            return;
          }
          case "0": case "^": syncCmdBlock(0); return;
          case "$": syncCmdBlock(val.length); return;
          case "x":
            if (pos < val.length) {
              cmdInput.value = val.slice(0, pos) + val.slice(pos + 1);
              syncCmdBlock(pos);
              updateCmdSuggestions();
            }
            return;
          case "D":
            cmdInput.value = val.slice(0, pos);
            syncCmdBlock(pos);
            updateCmdSuggestions();
            return;
          case "Enter":
            if (state.mode === MODES.FIND) {
              const q = cmdInput.value;
              closePromptBar();
              if (q) {
                runFind(q, true);
                if (state.find.ranges.length === 0) showToast(`Pattern not found: ${q}`, 2200, true);
              }
            } else if (!openSelectedSuggestion(false)) {
              executeCommand(cmdInput.value);
            }
            return;
          case "Escape":
          case "q":
            if (state.mode === MODES.FIND) {
              clearFindHighlights();
              state.find.query = "";
            }
            closePromptBar();
            return;
        }
        return;
      }

      if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
        e.preventDefault();
        if (cmdInput.value.trim().length > 0 || state.cmdSuggestions.filtered.length > 0) {
          setCmdVimMode("NORMAL");
        } else {
          if (state.mode === MODES.FIND) {
            clearFindHighlights();
            state.find.query = "";
          }
          closePromptBar();
        }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        if (state.mode === MODES.FIND) {
          const q = cmdInput.value;
          closePromptBar();
          if (q) {
            runFind(q, true);
            if (state.find.ranges.length === 0) {
              showToast(`Pattern not found: ${q}`, 2200, true);
            }
          }
        } else if (!openSelectedSuggestion(false)) {
          executeCommand(cmdInput.value);
        }
        return;
      }
      if (state.mode === MODES.COMMAND) {
        if (e.key === "Tab" && state.cmdSuggestions.filtered.length > 0) {
          e.preventDefault();
          moveCmdSuggestion(e.shiftKey ? -1 : 1);
          return;
        }
        if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
          if (state.cmdSuggestions.filtered.length > 0) {
            e.preventDefault();
            moveCmdSuggestion(-1);
            return;
          }
          if (state.cmdHistory.length === 0) return;
          e.preventDefault();
          if (state.cmdHistoryIdx === -1) {
            state.cmdHistoryIdx = state.cmdHistory.length - 1;
          } else if (state.cmdHistoryIdx > 0) {
            state.cmdHistoryIdx--;
          }
          cmdInput.value = state.cmdHistory[state.cmdHistoryIdx];
          cmdInput.setSelectionRange(cmdInput.value.length, cmdInput.value.length);
          updateCmdSuggestions();
          return;
        }
        if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
          if (state.cmdSuggestions.filtered.length > 0) {
            e.preventDefault();
            moveCmdSuggestion(1);
            return;
          }
          if (state.cmdHistoryIdx === -1) return;
          e.preventDefault();
          if (state.cmdHistoryIdx < state.cmdHistory.length - 1) {
            state.cmdHistoryIdx++;
            cmdInput.value = state.cmdHistory[state.cmdHistoryIdx];
          } else {
            state.cmdHistoryIdx = -1;
            cmdInput.value = "";
          }
          cmdInput.setSelectionRange(cmdInput.value.length, cmdInput.value.length);
          updateCmdSuggestions();
        }
      }
    });

    document.documentElement.appendChild(host);
    hud = {
      host,
      rootEl: shadow.getElementById("hudRoot"),
      dockEl: shadow.getElementById("dock"),
      hintsLayer: shadow.getElementById("hintsLayer"),
      findRing: shadow.getElementById("findRing"),
      tabStrip: shadow.getElementById("tabStrip"),
      tabCountEl: shadow.getElementById("tabCount"),
      modeEl: shadow.getElementById("mode"),
      urlEl: shadow.getElementById("url"),
      cmdWrap: shadow.getElementById("cmdWrap"),
      cmdSuggest: shadow.getElementById("cmdSuggest"),
      cmdPrefix: shadow.getElementById("cmdPrefix"),
      cmdInput,
      toastEl: shadow.getElementById("toast"),
      findEl: shadow.getElementById("findCount"),
      keysEl: shadow.getElementById("keys"),
      scrollEl: shadow.getElementById("scroll"),
      scrollTrack: shadow.getElementById("scrollTrack"),
      scrollThumb: shadow.getElementById("scrollThumb"),
      dlCard,
      dlIcon: shadow.getElementById("dlIcon"),
      dlTitle: shadow.getElementById("dlTitle"),
      dlSub: shadow.getElementById("dlSub"),
      helpEl: shadow.getElementById("help"),
      helpBody: shadow.getElementById("helpBody"),
      helpTable: shadow.getElementById("helpTable"),
      helpEmpty: shadow.getElementById("helpEmpty"),
      helpSearch,
      pickerWrap,
      pickerTitle: shadow.getElementById("pickerTitle"),
      pickerCount: shadow.getElementById("pickerCount"),
      pickerInputWrap,
      pickerPrefix: shadow.getElementById("pickerPrefix"),
      pickerInput,
      pickerList: shadow.getElementById("pickerList"),
      opCreateForm: shadow.getElementById("opCreateForm"),
      opNewTitle: shadow.getElementById("opNewTitle"),
      opNewUrl: shadow.getElementById("opNewUrl"),
      opNewUser: shadow.getElementById("opNewUser"),
      opNewPass: shadow.getElementById("opNewPass"),
      opGenBtn: shadow.getElementById("opGenBtn"),
      opCopyBtn: shadow.getElementById("opCopyBtn"),
      opCancelBtn: shadow.getElementById("opCancelBtn"),
      opSaveBtn: shadow.getElementById("opSaveBtn"),
      voicePill: shadow.getElementById("voicePill"),
      voiceBars: shadow.getElementById("voiceBars"),
      voiceTimer: shadow.getElementById("voiceTimer"),
      voiceStatus: shadow.getElementById("voiceStatus"),
      loadBar: shadow.getElementById("loadBar"),
      loadSpin: shadow.getElementById("loadSpin"),
    };
    if (state.theme && hud.rootEl) {
      hud.rootEl.dataset.theme = state.theme;
    }
    if (hud.rootEl) {
      const z = state.pageZoom || 1.0;
      const hintPx = Math.round(12 * Math.max(0.95, Math.min(1.45, z)));
      hud.rootEl.style.setProperty("--hint-font-size", `${hintPx}px`);
    }
    renderHud();
    renderTabs();
  }

  function hookHistory() {
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function (...args) {
      const res = origPush.apply(this, args);
      syncTitleAndUrl();
      return res;
    };
    history.replaceState = function (...args) {
      const res = origReplace.apply(this, args);
      syncTitleAndUrl();
      return res;
    };
    window.addEventListener("popstate", syncTitleAndUrl);
    window.addEventListener("hashchange", syncTitleAndUrl);
  }

  function ensureHudOnTop() {
    if (!hud || !hud.host || !document.documentElement) return;
    if (document.documentElement.lastElementChild !== hud.host) {
      document.documentElement.appendChild(hud.host);
    }
  }

  window.addEventListener("message", (ev) => {
    const data = ev.data;
    if (!data || data.__vimBrowserKey !== true) return;
    // Do NOT call window.focus() here: blurring the active iframe immediately dismisses
    // click-outside/blur popovers like Gmail's Account Switcher or Chrome promo card.
    handleKeyDown({
      key: data.key,
      ctrlKey: Boolean(data.ctrlKey),
      metaKey: Boolean(data.metaKey),
      altKey: Boolean(data.altKey),
      shiftKey: Boolean(data.shiftKey),
      preventDefault() {},
      stopImmediatePropagation() {},
    });
  });

  window.addEventListener("keydown", handleKeyDown, true);
  window.addEventListener(
    "keypress",
    (e) => {
      // Sites like Gmail bind shortcuts on `keypress` in capture phase on `document`.
      // Stop propagation at `window` capture so Gmail can neither open its own `?` modal
      // nor eat letters typed into our Shadow DOM HUD inputs (helpSearch, cmdInput, pickerInput).
      if (hud && document.activeElement === hud.host) {
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }
      if (state.mode !== MODES.INSERT && state.mode !== MODES.PASSTHROUGH) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    },
    true
  );
  window.addEventListener(
    "scroll",
    (e) => {
      if (scrollProbeActive) return;
      if (state.mode === MODES.HINTS && state.hints) {
        const isWinScroll = e.target === document || e.target === document.documentElement || e.target === document.body;
        const settled = Date.now() - (state.hints.openedAt || 0) > 120;
        if (
          Math.abs(window.scrollY - (state.hints.startScrollY || 0)) > 4 ||
          (!isWinScroll && settled)
        ) {
          cancelHints(true);
        }
      }
      updateScrollIndicator();
    },
    true
  );
  window.addEventListener("resize", () => {
    if (state.mode === MODES.HINTS) cancelHints(true);
  });
  window.addEventListener(
    "pointerdown",
    (e) => {
      // Allow any input focus triggered by a user click (including wrapper divs that
      // programmatically focus an inner <input>/<textarea>, like Google Search).
      const target = e.composedPath ? e.composedPath()[0] : e.target;
      if (hud && (target === hud.host || hud.host.contains(target))) return;
      state.allowInsert = true;
      state.lastClickAt = Date.now();
      if (
        isEditable(target) &&
        (state.mode === MODES.INPUT_NORMAL ||
          state.mode === MODES.INPUT_VISUAL ||
          state.mode === MODES.INPUT_VLINE)
      ) {
        vimInput.mode = "normal";
        vimInput.pendingOp = "";
        vimInput.count = "";
        setMode(MODES.INSERT);
      }
      // Track the clicked scrollable pane (e.g. side menu, modal, main content) so j/k scrolls it.
      // Never lock activeScrollEl to a <textarea>/<input> or tiny box.
      let cur = target;
      while (cur && cur !== document && cur !== document.documentElement) {
        if (
          cur.nodeType === 1 &&
          cur.tagName !== "TEXTAREA" &&
          cur.tagName !== "INPUT" &&
          isElementScrollable(cur, "y")
        ) {
          state.activeScrollEl = cur;
          break;
        }
        cur = cur.parentElement;
      }
    },
    true
  );
  let autoBlurWindowStart = 0;
  let autoBlurCount = 0;

  window.__VIM_DROP_FILES__ = (items, x, y) => {
    try {
      if (!Array.isArray(items) || items.length === 0) return;
      const dt = new DataTransfer();
      for (const it of items) {
        const bin = atob(it.b64 || "");
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        dt.items.add(new File([bytes], it.name || "file", { type: it.mime || "application/octet-stream" }));
      }
      const cx = Math.max(0, Math.min(window.innerWidth - 1, Number(x) || 0));
      const cy = Math.max(0, Math.min(window.innerHeight - 1, Number(y) || 0));
      const target = document.elementFromPoint(cx, cy) || document.activeElement || document.body;
      if (!target) return;

      // 1. Prefer the nearest <input type="file"> inside the dropped panel/composer (e.g. Slack
      //    thread composer vs main channel composer, GitHub comment box, ChatGPT, Claude, WhatsApp).
      //    Walking up from `target` guarantees dropping on a thread attaches to THAT thread!
      let fileInput = target.tagName === "INPUT" && target.type === "file" ? target : null;
      let cur = target;
      for (let depth = 0; !fileInput && cur && cur !== document.body && cur !== document.documentElement && depth < 16; depth++) {
        if (cur.querySelector) {
          fileInput = cur.querySelector('input[type="file"]:not([disabled])');
        }
        cur = cur.parentElement;
      }
      if (fileInput) {
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event("input", { bubbles: true }));
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        const label = items.length === 1 ? items[0].name : `${items.length} files`;
        showToast(`Attached ${label}`);
        return;
      }

      // 2. Otherwise dispatch standard HTML5 DragEvents (for custom drop zones without <input type="file">).
      const makeDragEv = (name) =>
        new DragEvent(name, {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: cx,
          clientY: cy,
          dataTransfer: dt,
        });
      target.dispatchEvent(makeDragEv("dragenter"));
      target.dispatchEvent(makeDragEv("dragover"));
      setTimeout(() => {
        try {
          const dropTarget = document.elementFromPoint(cx, cy) || target;
          dropTarget.dispatchEvent(makeDragEv("dragover"));
          dropTarget.dispatchEvent(makeDragEv("drop"));
          const label = items.length === 1 ? items[0].name : `${items.length} files`;
          showToast(`Dropped ${label}`);
        } catch (err) {
          showToast(`File drop failed: ${err && err.message ? err.message : err}`, 2600, true);
        }
      }, 60);
    } catch (err) {
      showToast(`File drop failed: ${err && err.message ? err.message : err}`, 2600, true);
    }
  };

  window.__VIM_SET_ZOOM__ = (z) => {
    const val = typeof z === "number" && Number.isFinite(z) && z > 0.2 ? z : 1.0;
    state.pageZoom = val;
    if (document.documentElement) {
      document.documentElement.style.zoom = Math.abs(val - 1.0) < 0.001 ? "" : String(val);
    }
    if (hud && hud.host) {
      hud.host.style.zoom = Math.abs(val - 1.0) < 0.001 ? "" : String(1 / val);
    }
    if (hud && hud.rootEl) {
      const hintPx = Math.round(12 * Math.max(0.95, Math.min(1.45, val)));
      hud.rootEl.style.setProperty("--hint-font-size", `${hintPx}px`);
    }
  };

  window.__VIM_FORCE_NORMAL__ = () => {
    state.allowInsert = false;
    autoBlurCount = 0;
    vimInput.el = null;
    vimInput.mode = "normal";
    vimInput.pendingOp = "";
    vimInput.count = "";
    const active = getDeepActiveElement();
    if (isEditable(active) && typeof active.blur === "function") {
      try {
        active.blur();
      } catch (_) {}
    }
    if (
      state.mode === MODES.INSERT ||
      state.mode === MODES.INPUT_NORMAL ||
      state.mode === MODES.INPUT_VISUAL ||
      state.mode === MODES.INPUT_VLINE
    ) {
      setMode(MODES.NORMAL);
    }
  };

  window.addEventListener(
    "focusin",
    () => {
      if (
        state.mode === MODES.COMMAND ||
        state.mode === MODES.FIND ||
        state.mode === MODES.HINTS ||
        state.mode === MODES.VISUAL ||
        state.mode === MODES.INSPECT ||
        state.mode === MODES.PICKER ||
        state.helpOpen
      ) {
        return;
      }
      const active = getDeepActiveElement();
      if (isEditable(active)) {
        if (!state.allowInsert) {
          // Block page autofocus on load, with a loop guard so focus-trap SPAs (like Slack)
          // that synchronously re-focus on blur can never trigger a 100% CPU focus/blur storm.
          const now = Date.now();
          if (now - autoBlurWindowStart > 400) {
            autoBlurWindowStart = now;
            autoBlurCount = 0;
          }
          autoBlurCount++;
          if (autoBlurCount <= 2 && typeof active.blur === "function") {
            active.blur();
          }
          setMode(MODES.NORMAL);
        } else {
          setMode(MODES.INSERT);
        }
      } else {
        setMode(MODES.NORMAL);
      }
    },
    true
  );
  window.addEventListener(
    "focusout",
    () => {
      if (
        state.mode === MODES.COMMAND ||
        state.mode === MODES.FIND ||
        state.mode === MODES.HINTS ||
        state.mode === MODES.VISUAL ||
        state.mode === MODES.INSPECT ||
        state.mode === MODES.PICKER ||
        state.helpOpen
      ) {
        return;
      }
      setTimeout(() => {
        if (
          state.mode === MODES.COMMAND ||
          state.mode === MODES.FIND ||
          state.mode === MODES.HINTS ||
          state.mode === MODES.VISUAL ||
          state.mode === MODES.INSPECT
        ) {
          return;
        }
        const active = getDeepActiveElement();
        if (
          isEditable(active) &&
          (state.mode === MODES.INPUT_NORMAL ||
            state.mode === MODES.INPUT_VISUAL ||
            state.mode === MODES.INPUT_VLINE)
        ) {
          return;
        }
        if (isEditable(active) && state.allowInsert) {
          setMode(MODES.INSERT);
        } else {
          vimInput.el = null;
          vimInput.mode = "normal";
          if (Date.now() - (state.lastClickAt || 0) > 250) {
            state.allowInsert = false;
          }
          setMode(MODES.NORMAL);
        }
      }, 0);
    },
    true
  );

  hookHistory();

  function injectSlimScrollbar() {
    if (document.querySelector("style[data-vim-browser-scrollbar]")) return;
    const style = document.createElement("style");
    style.setAttribute("data-vim-browser-scrollbar", "1");
    style.textContent = `
      html {
        scrollbar-width: none !important;
      }
      html::-webkit-scrollbar,
      body::-webkit-scrollbar {
        display: none !important;
        width: 0 !important;
        height: 0 !important;
      }
      ::-webkit-scrollbar {
        width: 6px;
        height: 6px;
      }
      ::-webkit-scrollbar-track {
        background: transparent;
      }
      ::-webkit-scrollbar-thumb {
        background: rgba(148, 163, 184, 0.28);
        border-radius: 999px;
      }
      ::-webkit-scrollbar-thumb:hover {
        background: rgba(52, 211, 153, 0.55);
      }
      ::-webkit-scrollbar-corner {
        background: transparent;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function onReady() {
    try {
      injectSlimScrollbar();
      mountHud();
    } catch (_) {}
    syncTitleAndUrl();
    ipcSend({ type: "ready" });

    // Blur any HTML autofocus input so every page always starts in NORMAL mode.
    if (!state.allowInsert) {
      const active = getDeepActiveElement();
      if (isEditable(active) && typeof active.blur === "function") {
        active.blur();
      }
      setMode(MODES.NORMAL);
    }

    // Ensure HUD is mounted at the end of documentElement once on ready.
    // Do NOT attach a continuous MutationObserver on documentElement: SPAs like Slack
    // re-append their own portal roots on mutation, causing a 100% CPU ping-pong loop.
    ensureHudOnTop();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", onReady, { once: true });
  } else {
    onReady();
  }
})();
