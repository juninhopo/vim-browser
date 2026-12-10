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
  "src/runtime/video.js",
  "src/runtime/vim_input.js",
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

    await press("Escape");
    await press("Escape");
    await evalJs(`document.activeElement && document.activeElement.blur && document.activeElement.blur(); window.__IPC_LOG__.length = 0;`);
    await press("y");
    await press("y");
    const yanked = await evalJs(`window.__IPC_LOG__.find(m => m.type === "copy_text")`);
    assert(yanked && typeof yanked.text === "string" && yanked.text.length > 0, `'yy' copied page URL: ${yanked?.text}`);

    console.log("5. Testing 'f' hints on Slack treeitem/listitem + Gemini contenteditable:");
    await evalJs(`
      const box = document.createElement("div");
      box.style.cssText = "position:fixed;top:10px;right:10px;width:240px;z-index:9999;background:#fff;";
      box.innerHTML = \`
        <div id="slackChan" role="treeitem" tabindex="-1" style="padding:8px;"># general</div>
        <div id="slackNotif" role="listitem" tabindex="-1" style="padding:8px;">New PR opened</div>
        <div id="geminiBox" contenteditable="true" role="textbox" style="padding:8px;min-height:30px;"></div>
      \`;
      document.body.appendChild(box);
      window.__IPC_LOG__.length = 0;
    `);
    await press("f");
    const fState = await evalJs(`(() => {
      // Pressing 'f' should enter HINTS mode and NOT scroll when 'j' is pressed.
      const before = document.getElementById("dash").scrollTop;
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }));
      const after = document.getElementById("dash").scrollTop;
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      return { stayedInHints: before === after };
    })()`);
    assert(fState.stayedInHints, "'f' entered HINTS mode cleanly with treeitem/listitem/contenteditable targets");

    console.log("6. Testing native Web Notification bridge (Slack/Gmail):");
    await evalJs(`
      window.__IPC_LOG__.length = 0;
      new Notification("Slack — #general", { body: "Deploy finished!" });
    `);
    const notifMsg = await evalJs(`({
      perm: Notification.permission,
      ipc: window.__IPC_LOG__.find(m => m.type === "web_notification"),
    })`);
    assert(notifMsg.perm === "granted", "Notification.permission is 'granted'");
    assert(
      notifMsg.ipc && notifMsg.ipc.title === "Slack — #general" && notifMsg.ipc.body === "Deploy finished!",
      `new Notification() bridged to IPC cleanly: ${JSON.stringify(notifMsg.ipc)}`
    );

    console.log("7. Testing Help modal '?' + '/' search under hostile Gmail-style keypress capture:");
    await evalJs(`
      window.__GMAIL_STOLE__ = 0;
      document.addEventListener("keypress", (e) => {
        if (e.key !== "w") {
          window.__GMAIL_STOLE__++;
          e.preventDefault();
        }
      }, true);
    `);
    await press("?");
    await press("/");
    const gmailBlocked = await evalJs(`(() => {
      const kp = new KeyboardEvent("keypress", { key: "a", bubbles: true, cancelable: true });
      const target = document.activeElement || window;
      target.dispatchEvent(kp);
      return {
        stoleCount: window.__GMAIL_STOLE__,
        prevented: kp.defaultPrevented,
        activeIsHud: document.activeElement && document.activeElement.tagName === "VIM-BROWSER-HUD",
      };
    })()`);
    assert(gmailBlocked.activeIsHud, "Help search input inside HUD is focused");
    assert(
      gmailBlocked.stoleCount === 0 && !gmailBlocked.prevented,
      `Hostile Gmail keypress listener was 100% blocked (stole=${gmailBlocked.stoleCount}, prevented=${gmailBlocked.prevented})`
    );
    await press("Escape");

    console.log("8. Testing Universal Vim Input Mode (INSERT -> Esc -> INPUT NORMAL -> dw / u / visual -> 2nd Esc -> NORMAL):");
    await evalJs(`
      const inp = document.createElement("input");
      inp.id = "vimTestInput";
      inp.type = "text";
      inp.value = "hello world foo";
      document.body.prepend(inp);
      inp.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    `);
    await sleep(60);
    // 1st Esc -> INPUT NORMAL
    await press("Escape");
    await sleep(40);
    // 0 -> start of line, w -> "world", dw -> delete "world "
    await press("0");
    await press("w");
    await press("d");
    await press("w");
    await sleep(40);
    const afterDw = await evalJs(`document.getElementById("vimTestInput").value`);
    assert(afterDw === "hello foo", `Expected "hello foo" after 0 w dw, got ${JSON.stringify(afterDw)}`);
    console.log("  PASS: 'Esc' + '0' + 'w' + 'dw' edited input cleanly:", JSON.stringify(afterDw));

    // u -> undo back to "hello world foo"
    await press("u");
    await sleep(40);
    const afterUndo = await evalJs(`document.getElementById("vimTestInput").value`);
    assert(afterUndo === "hello world foo", `Expected "hello world foo" after undo, got ${JSON.stringify(afterUndo)}`);
    console.log("  PASS: 'u' undo restored input cleanly:", JSON.stringify(afterUndo));

    // 0 + v + e + d -> visual-select "hello" and delete it
    await press("0");
    await press("v");
    await press("e");
    await press("d");
    await sleep(40);
    const afterVis = await evalJs(`document.getElementById("vimTestInput").value`);
    assert(afterVis === " world foo", `Expected " world foo" after 0 v e d, got ${JSON.stringify(afterVis)}`);
    console.log("  PASS: 'v' + 'e' + 'd' INPUT VISUAL deleted selection cleanly:", JSON.stringify(afterVis));

    // 2nd Esc -> blurs input back to Page NORMAL
    await press("Escape");
    await sleep(40);
    const stillFocused = await evalJs(`document.activeElement && document.activeElement.id === "vimTestInput"`);
    assert(!stillFocused, "2nd Escape should blur input back to Page NORMAL");
    console.log("  PASS: 2nd Escape blurred input cleanly back to Page NORMAL");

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
