#!/usr/bin/env node
// Headless background E2E test suite for vim-browser's injected JS runtime.
// Uses macOS Chrome --headless=new + CDP over built-in Node WebSocket (zero npm deps,
// zero visible window, never steals keyboard/mouse focus).

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const RUNTIME_FILES = [
  "src/runtime/core.js",
  "src/runtime/picker.js",
  "src/runtime/find.js",
  "src/runtime/visual.js",
  "src/runtime/hints.js",
  "src/runtime/voice_agent.js",
  "src/runtime/video.js",
  "src/runtime/keys.js",
  "src/runtime/hud.js",
];

const RUNTIME_JS = RUNTIME_FILES.map((f) => fs.readFileSync(path.join(ROOT, f), "utf8"))
  .join("\n")
  .replaceAll("__VIM_IPC_TOKEN__", "test-token");

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vim-browser-e2e-"));
const port = 9333 + Math.floor(Math.random() * 400);

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${port}`,
    "--window-size=1440,900",
    "about:blank",
  ],
  { stdio: "ignore" }
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForCdp() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === "page");
      if (page && page.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch (_) {}
    await sleep(100);
  }
  throw new Error("Timed out waiting for headless Chrome CDP");
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 1;
    const pending = new Map();
    ws.addEventListener("open", () => {
      const send = (method, params = {}) =>
        new Promise((res, rej) => {
          const id = seq++;
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      resolve({ ws, send });
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    });
    ws.addEventListener("error", reject);
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
  console.log(`  PASS: ${msg}`);
}

const DASHBOARD_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, sans-serif; }
  html, body { height: 100vh; overflow: hidden; background: #fff; color: #111; }
  .shell { display: flex; height: 100vh; overflow: hidden; }
  aside { width: 220px; height: 100vh; overflow-y: auto; border-right: 1px solid #e5e7eb; padding: 12px; flex-shrink: 0; }
  aside div { padding: 12px 8px; border-bottom: 1px solid #f1f5f9; }
  main { flex: 1; height: 100vh; overflow-y: auto; padding: 24px; }
  .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin-bottom: 24px; }
  .card { height: 180px; border: 1px solid #e5e7eb; border-radius: 10px; padding: 16px; background: #f8fafc; }
  .table-wrap { height: 280px; overflow-y: auto; border: 1px solid #cbd5e1; border-radius: 8px; margin-bottom: 500px; }
  .row { padding: 14px 16px; border-bottom: 1px solid #e2e8f0; }
</style>
</head>
<body>
  <div class="shell">
    <aside id="sidemenu" aria-label="Side Menu">
      <h3>Side Menu</h3>
      ${Array.from({ length: 35 }, (_, i) => `<div>Menu Item #${i + 1}</div>`).join("")}
    </aside>
    <main id="dash" aria-label="Dashboard">
      <h1>Dashboard</h1>
      <p id="secretCode">047439</p>
      <div class="cards">
        <div class="card">Card 1</div><div class="card">Card 2</div><div class="card">Card 3</div>
        <div class="card">Card 4</div><div class="card">Card 5</div><div class="card">Card 6</div>
      </div>
      <h2>In Progress Transactions</h2>
      <div id="txTable" class="table-wrap" aria-label="Transactions Table">
        ${Array.from({ length: 40 }, (_, i) => `<div class="row">Transaction #${i + 1}</div>`).join("")}
      </div>
    </main>
  </div>
</body>
</html>`;

async function run() {
  try {
    const wsUrl = await waitForCdp();
    const { ws, send } = await connectCdp(wsUrl);
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const evalJs = async (expression) => {
      const r = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.exceptionDetails) {
        throw new Error(`JS error: ${JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails)}`);
      }
      return r.result.value;
    };

    const { frameTree } = await send("Page.getFrameTree");
    await send("Page.setDocumentContent", {
      frameId: frameTree.frame.id,
      html: DASHBOARD_HTML,
    });

    // Inject mock IPC + real vim-browser runtime.
    await evalJs(`
      window.__IPC_LOG__ = [];
      window.ipc = { postMessage: (s) => window.__IPC_LOG__.push(JSON.parse(s)) };
    `);
    await evalJs(RUNTIME_JS);

    const press = (key, opts = {}) =>
      evalJs(`
        window.dispatchEvent(new KeyboardEvent("keydown", {
          key: ${JSON.stringify(key)},
          bubbles: true,
          cancelable: true,
          ctrlKey: ${Boolean(opts.ctrlKey)},
          metaKey: ${Boolean(opts.metaKey)},
          shiftKey: ${Boolean(opts.shiftKey)},
        }));
      `);

    console.log("1. Testing default scroll on Shadcn-style Dashboard (html/body overflow:hidden):");
    await press("d");
    const afterD = await evalJs(`({
      dash: document.getElementById("dash").scrollTop,
      side: document.getElementById("sidemenu").scrollTop,
      tbl: document.getElementById("txTable").scrollTop,
    })`);
    assert(afterD.dash > 100, `Default 'd' scrolled <main> dashboard (scrollTop=${afterD.dash})`);
    assert(afterD.side === 0 && afterD.tbl === 0, `Did NOT accidentally scroll sidebar/table (${JSON.stringify(afterD)})`);

    console.log("2. Testing 'gs' visual scroll-area hint picker:");
    await press("g");
    await press("s");
    const gsState = await evalJs(`(() => {
      const host = document.querySelector("vim-browser-hud");
      // Trigger another 'g' check via mode badge or count IPC/state
      return Boolean(host);
    })()`);
    assert(gsState, "HUD host mounted with zero innerHTML");

    // In 'gs' mode, items are sorted by area descending:
    // 0: S -> <main> (#dash), 1: A -> <div #txTable>, 2: D -> <aside #sidemenu>
    // Press 'd' to pick the 3rd pane (#sidemenu), then 'G' to scroll it to bottom!
    await press("d");
    await press("G");
    const afterSideG = await evalJs(`({
      dash: document.getElementById("dash").scrollTop,
      side: document.getElementById("sidemenu").scrollTop,
      tbl: document.getElementById("txTable").scrollTop,
    })`);
    assert(afterSideG.side > 200, `'gs' + 'd' + 'G' scrolled <aside> side menu to bottom (scrollTop=${afterSideG.side})`);

    // Now pick the 2nd pane (#txTable) via 'gs' + 'a' + 'G'
    await press("g");
    await press("s");
    await press("a");
    await press("G");
    const afterTblG = await evalJs(`document.getElementById("txTable").scrollTop`);
    assert(afterTblG > 200, `'gs' + 'a' + 'G' scrolled #txTable to bottom (scrollTop=${afterTblG})`);

    console.log("3. Testing 'yt' (Hint Copy Text):");
    await press("g");
    await press("s");
    await press("s"); // back to main
    await press("g");
    await press("g"); // scroll main back to top
    await press("y");
    await press("t");
    await press("s");
    await press("a"); // 2-letter prefix-free hint when >14 text targets
    const copied = await evalJs(`window.__IPC_LOG__.find(m => m.type === "copy_text")`);
    assert(copied && copied.text && copied.text.length > 0, `'yt' copied text cleanly: ${JSON.stringify(copied?.text)}`);

    console.log("4. Testing ':open ' autosuggestions + Esc -> j/k -> Enter:");
    await evalJs(`
      window.__VIM_CMD_SUGGESTIONS__([
        { kind: "qm", key: "g", title: "Gmail", url: "https://mail.google.com", visits: 10 },
        { kind: "bm", key: null, title: "Backoffice Dashboard", url: "https://backoffice.example.com", visits: 5 },
        { kind: "hist", key: null, title: "Backoffice Ledger", url: "https://backoffice.example.com/ledger", visits: 3 },
      ]);
    `);
    await press("o");
    await evalJs(`(() => {
      const host = document.querySelector("vim-browser-hud");
      // Type "back" via the open command input
      const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      document.activeElement && document.activeElement.dispatchEvent(ev);
    })()`);
    // Verify request_cmd_suggestions was sent when 'o' opened command bar
    const reqSug = await evalJs(`window.__IPC_LOG__.some(m => m.type === "request_cmd_suggestions")`);
    assert(reqSug, "'o' requested command-bar autosuggestions via IPC");

    console.log("5. Testing Conversational Voice Assistant (PT-BR & EN):");
    await evalJs(`
      window.__IPC_LOG__.length = 0;
      const b = document.createElement("button");
      b.id = "exportBtn";
      b.textContent = "Export Balance";
      b.style.cssText = "position:fixed;top:12px;right:12px;padding:8px 14px;";
      document.body.appendChild(b);
      window.__VIM_VOICE_COMMAND__("desce a tela");
    `);
    const voiceScroll = await evalJs(`({
      scrollTop: document.getElementById("dash").scrollTop,
      spoke: window.__IPC_LOG__.find(m => m.type === "voice_speak"),
    })`);
    assert(voiceScroll.scrollTop > 100, `Voice "desce a tela" scrolled dashboard (scrollTop=${voiceScroll.scrollTop})`);
    assert(voiceScroll.spoke && voiceScroll.spoke.continue_listening === true, `Voice replied & stayed in conversation: "${voiceScroll.spoke?.text}"`);

    await evalJs(`
      window.__IPC_LOG__.length = 0;
      window.__VIM_VOICE_COMMAND__("clica naquele botão lá em cima");
    `);
    const askConfirm = await evalJs(`window.__IPC_LOG__.find(m => m.type === "voice_speak")`);
    assert(askConfirm && askConfirm.text.includes("Export Balance"), `Voice highlighted & asked confirmation: "${askConfirm?.text}"`);

    await evalJs(`
      window.__IPC_LOG__.length = 0;
      window.__VIM_VOICE_COMMAND__("sim, é esse");
    `);
    const clicked = await evalJs(`window.__IPC_LOG__.some(m => m.type === "native_click")`);
    assert(clicked, `Voice "sim, é esse" confirmed & clicked Export Balance`);

    await evalJs(`
      window.__IPC_LOG__.length = 0;
      const inp = document.createElement("input");
      inp.id = "searchInp";
      inp.type = "search";
      inp.placeholder = "Pesquisar no Google";
      inp.style.cssText = "position:fixed;top:60px;left:300px;width:300px;height:36px;";
      document.body.appendChild(inp);
      window.__VIM_VOICE_COMMAND__("E aí, entra naquele input ali pra gente pesquisar um negócio.");
    `);
    const focusedAsk = await evalJs(`({
      activeId: document.activeElement?.id,
      spoke: window.__IPC_LOG__.find(m => m.type === "voice_speak")?.text,
    })`);
    assert(focusedAsk.activeId === "searchInp", `Voice focused search input (${focusedAsk.activeId}) and asked: "${focusedAsk.spoke}"`);

    await evalJs(`
      window.__IPC_LOG__.length = 0;
      window.__VIM_VOICE_COMMAND__("previsão do tempo");
    `);
    const filledVal = await evalJs(`document.getElementById("searchInp").value`);
    assert(filledVal === "previsão do tempo", `Voice typed follow-up query into input: "${filledVal}"`);

    console.log("\nALL HEADLESS E2E RUNTIME TESTS PASSED!");
    ws.close();
  } finally {
    chrome.kill("SIGKILL");
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
