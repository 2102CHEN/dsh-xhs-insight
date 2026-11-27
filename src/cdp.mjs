/**
 * Minimal Chrome DevTools Protocol client.
 *
 * No dependencies: Node's global WebSocket carries the frames, and the browser
 * is the user's own Chrome started with `--remote-debugging-port=0`, so there is
 * no Playwright install, no downloaded Chromium, and no `navigator.webdriver`
 * marker (we never pass `--enable-automation`).
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';

const DEFAULT_TIMEOUT = 30000;

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    ws.addEventListener('message', ev => this.#onMessage(ev));
    ws.addEventListener('close', () => this.#onClose());
    ws.addEventListener('error', () => this.#onClose());
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP websocket connect timeout')), 15000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP websocket error')); }, { once: true });
    });
    return new CDP(ws);
  }

  #onMessage(ev) {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve, reject, timer } = this.pending.get(msg.id);
      clearTimeout(timer);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message || 'CDP error'} (${msg.error.code})`));
      else resolve(msg.result);
      return;
    }
    if (msg.method) {
      const list = this.listeners.get(msg.method);
      if (list) for (const fn of list) { try { fn(msg.params); } catch (e) { /* listener errors are not fatal */ } }
    }
  }

  #onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('CDP connection closed'));
    }
    this.pending.clear();
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
    return () => {
      const list = this.listeners.get(method);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
  }

  send(method, params = {}, timeout = DEFAULT_TIMEOUT) {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timeout`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  close() {
    try { this.ws.close(); } catch { /* already gone */ }
  }
}

/* ------------------------------------------------------------------ */
/* Chrome process                                                      */
/* ------------------------------------------------------------------ */

export const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

export function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* keep looking */ }
  }
  return null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Start Chrome with its own profile directory and an ephemeral debugging port.
 * Resolves once the DevTools endpoint is reachable.
 */
async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/** Kill only our own browser: the command line pins the dedicated profile dir. */
function killProfile(dir) {
  return new Promise(resolve => {
    execFile('pkill', ['-f', `--user-data-dir=${dir}`], () => resolve());
  });
}

async function versionOk(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch { return false; }
}

/**
 * Start Chrome with its own profile directory.
 *
 * Two macOS realities this handles:
 * - the spawned process can exit 0 within a few hundred ms while the real
 *   browser keeps running (a handoff), so the child's exit status is NOT a
 *   failure signal — only the debug port is;
 * - `--remote-debugging-port=0` does not reliably leave `DevToolsActivePort`
 *   behind, so we pick a free port ourselves and poll it.
 *
 * If an earlier window for this profile is still alive (and we saved its port),
 * we reuse it instead of killing the user's logged-in window.
 */
export async function launchChrome({ userDataDir, headless = false, windowSize = '1280,900', noSandbox = false, logFile = null, portFile = null }) {
  fs.mkdirSync(userDataDir, { recursive: true });

  if (portFile) {
    try {
      const saved = Number(String(fs.readFileSync(portFile, 'utf8')).trim());
      if (saved && await versionOk(saved)) {
        return {
          port: saved, reused: true, proc: null, bin: 'reused',
          // The window is the user's own session; leave it open.
          close: async () => {},
        };
      }
    } catch { /* no usable saved port */ }
  }

  // A stale browser holding this profile would swallow the launch (handoff) and
  // never open the port we ask for, so clear it first.
  await killProfile(userDataDir);
  await sleep(300);

  const bin = findChrome();
  if (!bin) throw new Error('没有找到 Chrome / Chromium / Edge，请先安装其中一个浏览器。');

  const port = await freePort();
  try { fs.unlinkSync(path.join(userDataDir, 'DevToolsActivePort')); } catch { /* not there */ }
  try { fs.unlinkSync(path.join(userDataDir, 'SingletonLock')); } catch { /* not there */ }

  const args = [
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=Translate,MediaRouter',
    `--window-size=${windowSize}`,
    'about:blank',
  ];
  if (headless) args.unshift('--headless=new');
  if (noSandbox || process.env.XHS_CHROME_NO_SANDBOX === '1') args.push('--no-sandbox');
  args.push('--disable-dev-shm-usage');

  let stderrFd = 'ignore';
  try {
    if (logFile) {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      stderrFd = fs.openSync(logFile, 'a');
    }
  } catch { stderrFd = 'ignore'; }

  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', stderrFd], detached: false });
  proc.on('error', () => { /* surfaced by the port wait below */ });

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await versionOk(port)) {
      if (portFile) { try { fs.writeFileSync(portFile, String(port)); } catch { /* best effort */ } }
      return {
        port, proc, bin, reused: false,
        close: async () => {
          try { proc.kill('SIGTERM'); } catch { /* ignore */ }
          await killProfile(userDataDir);
          await sleep(200);
        },
      };
    }
    await sleep(300);
  }
  try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  throw new Error('Chrome 已在 30 秒内启动但调试端口没有响应。请关闭弹出的浏览器窗口后重试。');
}

async function fetchJson(url, timeout = 5000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ac.signal });
    return await res.json();
  } finally { clearTimeout(t); }
}

/** Attach to the first page target in a freshly started browser. */
export async function attachFirstPage(port) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, 4000);
      const page = (list || []).find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return CDP.connect(page.webSocketDebuggerUrl);
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error('没有找到可用的浏览器页面（target）。');
}
