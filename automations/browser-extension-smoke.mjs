#!/usr/bin/env node
// Issue #296 — Chromium Companion extension smoke test (single file, no npm deps; Node 24+).
//
// Drives an already running Edge/Chrome over the DevTools protocol (CDP) and
// asserts the MV3 extension end to end against an in-process mock loopback daemon:
//   A. load       extension is listed, ENABLED, zero manifest/runtime errors
//   B. defaults   liveControl off by default, side panel toggle unchecked with
//                 the default daemon URL (http://127.0.0.1:48129)
//   C. no-poll    bearer token set + liveControl false => zero poll requests
//   D. auth401    HTTP 401 pauses polling: exactly one poll in the window,
//                 pollStatus.state === 'paused_auth', lastError surfaced
//   E. dom_action miss reports ok:false + "No element matches ..."; positive
//                 click/fill controls mutate the fixture page
//
// Prerequisites (this script never launches or kills a browser):
//   1. Launch Edge with the unpacked extension and remote debugging on, using a
//      fresh profile directory:
//        msedge.exe --load-extension=<repo>\browser-extension `
//          --remote-debugging-port=9354 --user-data-dir=<fresh dir>
//      Branded Chrome 137+ ignores --load-extension from the CLI; use Edge,
//      Chrome for Testing, or start Chrome with --remote-debugging-port=9354
//      and load browser-extension/ manually at chrome://extensions
//      (Developer mode -> Load unpacked).
//   2. From the repo root:
//        node automations/browser-extension-smoke.mjs [report.json]
//
// Environment:
//   CDP_PORT   browser remote debugging port (default 9354)
//   MOCK_PORT  in-process mock daemon port on 127.0.0.1 (default 48199)
//
// The report is written to argv[2] (default automations/evidence/issue296-extension-smoke.json)
// and printed to stdout. Exit code is 0 only when all five checks pass.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_PATH = process.argv[2]
  ? path.resolve(process.cwd(), process.argv[2])
  : path.join(HERE, "evidence", "issue296-extension-smoke.json");
const CDP_PORT = Number(process.env.CDP_PORT || 9354);
const MOCK_PORT = Number(process.env.MOCK_PORT || 48199);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const DEFAULT_DAEMON_URL = "http://127.0.0.1:48129";
const EXT_NAME_RE = /KOVA WORK Companion/i;
const CHECKS_TOTAL = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 150, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
      lastError = null;
    } catch (e) {
      lastError = e;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ""}`);
    }
    await sleep(intervalMs);
  }
}

// ---------------------------------------------------------------------------
// Mock loopback daemon (127.0.0.1:MOCK_PORT)
//   GET  /v1/extension/poll : 401 unless Authorization: Bearer good-token
//                             (status configurable via POST /_mode {authStatus});
//                             requests are counted/timestamped for retry-storm checks
//   POST /v1/extension/result : accepts job results
//   GET  /page              : fixture page with a button/input for dom_action
//   GET  /health, /_stats  : liveness + request counts/timestamps
//   POST /_reset, /_mode    : clear stats, override poll status
// ---------------------------------------------------------------------------
const FIXTURE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>KOVA Extension Test Page</title></head>
<body><h1>KOVA Extension Test Page</h1>
<button id="present-btn" onclick="window.__clicked=(window.__clicked||0)+1">Click me</button>
<input id="name" type="text" value="" />
<input id="pw" type="password" />
<div id="marker"></div></body></html>`;

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => resolve(body));
  });
}

function startMockServer(port) {
  let authStatus = 401;
  const stats = { poll: [], page: [], all: [] };

  const server = http.createServer(async (req, res) => {
    const now = Date.now();
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    stats.all.push({ t: now, method: req.method, path: url.pathname, auth: Boolean(req.headers.authorization) });

    const send = (status, obj, headers = {}) => {
      const isHtml = typeof obj === "string";
      res.writeHead(status, {
        "Content-Type": isHtml ? "text/html; charset=utf-8" : "application/json",
        "Cache-Control": "no-store",
        ...headers,
      });
      res.end(isHtml ? obj : JSON.stringify(obj));
    };

    if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true, service: "mock-daemon" });

    if (req.method === "GET" && url.pathname === "/v1/extension/poll") {
      stats.poll.push({ t: now, auth: req.headers.authorization || null });
      const auth = req.headers.authorization || "";
      if (auth === "Bearer good-token") return send(200, { job: null });
      return send(authStatus, { error: "missing or invalid bearer token" });
    }

    if (req.method === "POST" && url.pathname === "/v1/extension/result") {
      await readBody(req);
      return send(200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/page") {
      stats.page.push({ t: now });
      return send(200, FIXTURE_HTML);
    }

    if (req.method === "GET" && url.pathname === "/_stats") return send(200, stats);

    if (req.method === "POST" && url.pathname === "/_reset") {
      stats.poll.length = 0;
      stats.page.length = 0;
      stats.all.length = 0;
      return send(200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/_mode") {
      const body = await readBody(req);
      try {
        const j = JSON.parse(body || "{}");
        if (typeof j.authStatus === "number") authStatus = j.authStatus;
      } catch {
        // Ignore malformed override bodies.
      }
      return send(200, { ok: true, authStatus });
    }

    return send(404, { error: "not found" });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

// ---------------------------------------------------------------------------
// Minimal CDP client over the browser-level WebSocket
// ---------------------------------------------------------------------------
let browserWs = null;
const pending = new Map();
let nextId = 1;

function rawSend(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    if (!browserWs || browserWs.readyState !== WebSocket.OPEN) {
      reject(new Error(`CDP socket not open (${method})`));
      return;
    }
    const id = nextId++;
    pending.set(id, { resolve, reject });
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    browserWs.send(JSON.stringify(msg));
  });
}

async function attach(targetId) {
  const { sessionId } = await rawSend("Target.attachToTarget", { targetId, flatten: true });
  await rawSend("Runtime.enable", {}, sessionId).catch(() => {});
  return sessionId;
}

async function evaluate(sessionId, expression) {
  const r = await rawSend(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    sessionId,
  );
  if (r.exceptionDetails) {
    throw new Error("JS: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  }
  return r.result?.value;
}

function createTarget(url) {
  return rawSend("Target.createTarget", { url }).then((r) => r.targetId);
}

async function mockJson(urlPath, method = "GET", body) {
  const res = await fetch(MOCK + urlPath, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

// ---------------------------------------------------------------------------
// Smoke run
// ---------------------------------------------------------------------------
const report = {
  issue: 296,
  startedAt: new Date().toISOString(),
  cdpPort: CDP_PORT,
  mockBaseUrl: MOCK,
  chrome: null,
  extensionId: null,
  checks: {},
  summary: {},
  result: "FAIL",
};

let mockServer = null;
const openedTargets = new Set();

async function closeTarget(targetId) {
  openedTargets.delete(targetId);
  await rawSend("Target.closeTarget", { targetId }).catch(() => {});
}

async function run() {
  mockServer = await startMockServer(MOCK_PORT);

  let version;
  try {
    version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
  } catch (e) {
    throw new Error(
      `No Chromium DevTools endpoint on 127.0.0.1:${CDP_PORT}. Launch Edge/Chrome with ` +
        `--load-extension=<repo>\\browser-extension --remote-debugging-port=${CDP_PORT} ` +
        `--user-data-dir=<fresh dir> first (${e.message})`,
    );
  }
  report.chrome = version.Browser;

  browserWs = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    browserWs.addEventListener("open", resolve, { once: true });
    browserWs.addEventListener("error", () => reject(new Error("CDP WebSocket connection failed")), { once: true });
  });
  browserWs.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    }
  });
  browserWs.addEventListener("close", () => {
    for (const { reject } of pending.values()) reject(new Error("CDP socket closed"));
    pending.clear();
  });

  // ---- A. load + errors via chrome://extensions developerPrivate (doubles as extension-id discovery) ----
  const targets0 = (await rawSend("Target.getTargets")).targetInfos;
  const swTarget0 = targets0.find(
    (t) => t.type === "service_worker" && /^chrome-extension:\/\/[a-p]{32}\/background\.js$/.test(t.url),
  );
  let extId = swTarget0 ? new URL(swTarget0.url).host : null;
  let loadInfo = null;
  {
    const t = await createTarget("chrome://extensions/");
    openedTargets.add(t);
    try {
      await sleep(1000);
      const s = await attach(t);
      let available = false;
      try {
        await waitFor(() => evaluate(s, `Boolean(globalThis.chrome?.developerPrivate?.getExtensionsInfo)`), {
          timeoutMs: 8000,
          label: "chrome.developerPrivate on chrome://extensions",
        });
        available = true;
      } catch {
        // Handled below as an inconclusive load check.
      }
      if (!available) {
        loadInfo = { error: "developerPrivate unavailable" };
      } else {
        const all = await evaluate(
          s,
          `(async () => await chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true, includeTerminated: true }))()`,
        );
        if (Array.isArray(all)) {
          const e =
            all.find((x) => x.id === extId) ||
            all.find((x) => EXT_NAME_RE.test(x.name || "")) ||
            all.find((x) => /KOVA Companion/i.test(x.name || ""));
          if (e) {
            extId = e.id;
            loadInfo = {
              id: e.id,
              name: e.name,
              version: e.version,
              state: e.state,
              manifestErrors: e.manifestErrors || [],
              runtimeErrors: e.runtimeErrors || [],
              disableReasons: e.disableReasons || {},
              installWarnings: e.installWarnings || [],
              permissions: e.permissions || {},
              hostPermissions: e.hostPermissions || [],
            };
          } else {
            loadInfo = { error: "extension not listed", ids: all.map((x) => x.id) };
          }
        } else {
          loadInfo = all;
        }
      }
    } finally {
      await closeTarget(t);
    }
  }
  if (!extId) throw new Error("KOVA extension not found: " + JSON.stringify(loadInfo));
  const extOrigin = `chrome-extension://${extId}`;
  report.extensionId = extId;
  {
    const errs = loadInfo && !loadInfo.error ? loadInfo : null;
    report.checks.load = {
      loadInfo,
      enabled: errs?.state === "ENABLED",
      zeroManifestErrors: Array.isArray(errs?.manifestErrors) && errs.manifestErrors.length === 0,
      zeroRuntimeErrors: Array.isArray(errs?.runtimeErrors) && errs.runtimeErrors.length === 0,
      pass: Boolean(
        errs &&
          errs.state === "ENABLED" &&
          Array.isArray(errs.manifestErrors) &&
          errs.manifestErrors.length === 0 &&
          Array.isArray(errs.runtimeErrors) &&
          errs.runtimeErrors.length === 0,
      ),
    };
  }

  // Wake the MV3 service worker via an extension page if it is idle, then find its target.
  {
    const waker = await createTarget(`${extOrigin}/sidepanel.html`);
    openedTargets.add(waker);
    await sleep(1500);
    await closeTarget(waker);
  }
  const swTarget = await waitFor(
    async () => {
      const infos = (await rawSend("Target.getTargets")).targetInfos;
      return infos.find((t) => t.type === "service_worker" && t.url === `${extOrigin}/background.js`) || null;
    },
    { timeoutMs: 10000, intervalMs: 300, label: "extension service worker target" },
  );
  const swSession = await attach(swTarget.targetId);

  // ---- B. defaults: Live control off, default loopback URL, empty token, poll idle ----
  await mockJson("/_reset", "POST");
  {
    const local = await evaluate(swSession, `(async () => await chrome.storage.local.get(null))()`);
    const session = await evaluate(swSession, `(async () => await chrome.storage.session.get(null))()`);

    const sp = await createTarget(`${extOrigin}/sidepanel.html`);
    openedTargets.add(sp);
    let ui = null;
    try {
      const spS = await attach(sp);
      await waitFor(
        () =>
          evaluate(
            spS,
            `(() => { const t = document.getElementById('liveToggle'); const u = document.getElementById('daemonUrl'); return Boolean(t && u && u.value); })()`,
          ),
        { timeoutMs: 8000, label: "side panel defaults" },
      );
      ui = await evaluate(
        spS,
        `(async () => ({
          liveToggleChecked: document.getElementById('liveToggle').checked,
          daemonUrl: document.getElementById('daemonUrl').value,
          tokenValue: document.getElementById('token').value,
          status: document.getElementById('status').textContent,
        }))()`,
      );
    } finally {
      await closeTarget(sp);
    }

    const liveControlDefaultOff = local.liveControl !== true;
    const storedDaemonUrl = local.daemonUrl ?? DEFAULT_DAEMON_URL;
    report.checks.defaults = {
      storageLocal: local,
      liveControlDefaultOff,
      storageSession: session,
      sidepanelUi: ui,
      sidepanelLiveToggleUnchecked: ui?.liveToggleChecked === false,
      sidepanelDefaultDaemonUrl: ui?.daemonUrl === DEFAULT_DAEMON_URL,
      pass: Boolean(
        liveControlDefaultOff &&
          storedDaemonUrl === DEFAULT_DAEMON_URL &&
          ui?.liveToggleChecked === false &&
          ui?.daemonUrl === DEFAULT_DAEMON_URL,
      ),
    };
  }

  // ---- C. with token set but liveControl false -> no polling ----
  {
    await evaluate(
      swSession,
      `(async () => { await chrome.storage.local.set({ daemonUrl: '${MOCK}', liveControl: false }); await chrome.storage.session.set({ bearerToken: 'bad-token' }); return true; })()`,
    );
    await sleep(4000);
    const stats = await mockJson("/_stats");
    report.checks.noPollWithoutLiveControl = {
      observationMs: 4000,
      pollRequests: stats.poll.length,
      pass: stats.poll.length === 0,
    };
  }

  // ---- D. HTTP 401 pauses polling, no retry storm ----
  {
    await mockJson("/_reset", "POST");
    // flip liveControl off then on to trigger a fresh config generation
    await evaluate(swSession, `(async () => { await chrome.storage.local.set({ liveControl: false }); return true; })()`);
    await sleep(300);
    await evaluate(
      swSession,
      `(async () => { await chrome.storage.local.set({ daemonUrl: '${MOCK}', liveControl: true }); await chrome.storage.session.set({ bearerToken: 'bad-token' }); return true; })()`,
    );
    await sleep(9000);
    const stats = await mockJson("/_stats");
    const session = await evaluate(swSession, `(async () => await chrome.storage.session.get(null))()`);
    const pollStatus = session.pollStatus ?? null;
    const lastError = session.lastError ?? null;
    const lastErrorSet = Boolean(lastError && (lastError.message || typeof lastError === "string"));
    const pausedAuth = pollStatus?.state === "paused_auth" && pollStatus?.status === 401;
    const noRetryStorm = stats.poll.length === 1;
    report.checks.auth401Pause = {
      observationMs: 9000,
      pollRequestsIn9s: stats.poll.length,
      pollTimestamps: stats.poll.map((p) => p.t),
      pollStatus,
      lastError,
      lastErrorSet,
      pausedAuth,
      noRetryStorm,
      pass: pausedAuth && lastErrorSet && noRetryStorm,
    };
  }

  // ---- E. dom_action miss reports ok:false (+ positive controls) ----
  {
    const page = await createTarget(`${MOCK}/page`);
    openedTargets.add(page);
    const pageS = await attach(page);
    await waitFor(
      () => evaluate(pageS, `document.readyState === 'complete' && Boolean(document.getElementById('present-btn'))`),
      { timeoutMs: 8000, label: "fixture page" },
    );
    await rawSend("Page.bringToFront", {}, pageS).catch(() => {});
    await sleep(500);

    // extension context to send runtime messages to the SW (popup page opened as a tab)
    const popup = await createTarget(`${extOrigin}/popup.html`);
    openedTargets.add(popup);
    const popupS = await attach(popup);
    await waitFor(() => evaluate(popupS, `Boolean(globalThis.chrome?.runtime?.id)`), {
      timeoutMs: 8000,
      label: "popup extension context",
    });
    // make sure the web page tab is the active tab in the focused window
    await rawSend("Page.bringToFront", {}, pageS).catch(() => {});
    await sleep(500);

    const sendDom = (action) =>
      evaluate(
        popupS,
        `(async () => {
          try { return await chrome.runtime.sendMessage({ type: 'dom_action', action: ${JSON.stringify(action)} }); }
          catch (e) { return { __error: String(e) }; }
        })()`,
      );

    const miss = await sendDom({ kind: "click", selector: "#does-not-exist" });
    const clickOk = await sendDom({ kind: "click", selector: "#present-btn" });
    const fillOk = await sendDom({ kind: "fill", selector: "#name", value: "kova-smoke" });
    const clickedCount = await evaluate(pageS, `window.__clicked || 0`);
    const inputValue = await evaluate(pageS, `document.getElementById('name').value`);

    const missOkFalse =
      miss?.ok === false &&
      miss?.result?.ok === false &&
      /No element matches #does-not-exist/.test(String(miss?.error || miss?.result?.error || ""));
    const positiveClick = clickOk?.ok === true && clickedCount === 1;
    const positiveFill = fillOk?.ok === true && inputValue === "kova-smoke";

    report.checks.domAction = {
      missResponse: miss,
      missOkFalse,
      positiveClick: clickOk,
      positiveClickCount: clickedCount,
      positiveFill: fillOk,
      positiveFillValue: inputValue,
      pass: missOkFalse && positiveClick && positiveFill,
    };

    await closeTarget(popup);
    await closeTarget(page);
  }
}

try {
  await run();
} catch (e) {
  report.error = String(e?.stack || e);
} finally {
  for (const targetId of [...openedTargets]) {
    await rawSend("Target.closeTarget", { targetId }).catch(() => {});
  }
  openedTargets.clear();
  try {
    browserWs?.close();
  } catch {
    // Ignore socket close errors.
  }
  if (mockServer) {
    mockServer.closeAllConnections?.();
    await new Promise((resolve) => mockServer.close(() => resolve()));
  }
}

const checks = report.checks;
const summary = {
  load: checks.load?.pass === true,
  defaults: checks.defaults?.pass === true,
  noPollWithoutLiveControl: checks.noPollWithoutLiveControl?.pass === true,
  auth401Pause: checks.auth401Pause?.pass === true,
  domAction: checks.domAction?.pass === true,
};
const checksPassed = Object.values(summary).filter(Boolean).length;
report.summary = { ...summary, checksPassed, checksTotal: CHECKS_TOTAL };
report.result = checksPassed === CHECKS_TOTAL && !report.error ? "PASS" : "FAIL";
report.finishedAt = new Date().toISOString();

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
if (report.result !== "PASS") process.exitCode = 1;
