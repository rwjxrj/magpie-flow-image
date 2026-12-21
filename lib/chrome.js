import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

export const DEFAULT_PROJECT_URL = process.env.FLOW_IMAGE_PROJECT_URL ?? "https://flow.google.com/";
export const DEFAULT_CDP_PORT = Number(process.env.FLOW_IMAGE_CDP_PORT ?? 9334);
export const HOME_DIR = process.env.FLOW_IMAGE_HOME ?? join(homedir(), ".flow-image-mcp");
export const DEFAULT_PROFILE_DIR = join(HOME_DIR, "chrome-profile");

const FLOW_HOSTS = /^https:\/\/(flow\.google\.com|labs\.google\/fx)/;
const DEFAULT_IDLE_MS = 10 * 60_000;

const CHROME_PATHS = [
  process.env.FLOW_IMAGE_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter(Boolean);

const browsers = new Map();
const managedChildren = new Map();
const idleTimers = new Map();
const busyCheckers = new Map();

export function inEnglish(url) {
  const u = new URL(url);
  u.searchParams.set("hl", "en");
  return u.toString();
}

export function chromeExecutable() {
  const found = CHROME_PATHS.find((p) => existsSync(p));
  if (!found) throw new Error("Google Chrome not found. Set FLOW_IMAGE_CHROME to your Chrome executable path.");
  return found;
}

export function isCdpUp(cdpPort = DEFAULT_CDP_PORT) {
  return fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
}

export function idleTimeoutMs() {
  const raw = process.env.FLOW_IMAGE_IDLE_MS ?? (process.env.FLOW_IMAGE_IDLE_MIN ? String(Number(process.env.FLOW_IMAGE_IDLE_MIN) * 60_000) : undefined);
  if (raw === undefined) return DEFAULT_IDLE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_IDLE_MS;
}

export function setPortBusyChecker(cdpPort, fn) {
  busyCheckers.set(cdpPort, fn);
}

export function touchBrowserActivity(cdpPort = DEFAULT_CDP_PORT) {
  const prev = idleTimers.get(cdpPort);
  if (prev) {
    clearTimeout(prev);
    idleTimers.delete(cdpPort);
  }
  const ms = idleTimeoutMs();
  if (!managedChildren.has(cdpPort) || ms <= 0) return;
  // A null child means this browser was adopted (already on our port), not spawned here.
  const timer = setTimeout(() => {
    idleTimers.delete(cdpPort);
    if (busyCheckers.get(cdpPort)?.()) {
      touchBrowserActivity(cdpPort);
      return;
    }
    void closeManagedBrowser(cdpPort);
  }, ms);
  timer.unref?.();
  idleTimers.set(cdpPort, timer);
}

export async function closeManagedBrowser(cdpPort = DEFAULT_CDP_PORT) {
  const timer = idleTimers.get(cdpPort);
  if (timer) {
    clearTimeout(timer);
    idleTimers.delete(cdpPort);
  }
  const child = managedChildren.get(cdpPort);
  const b = browsers.get(cdpPort);
  managedChildren.delete(cdpPort);
  browsers.delete(cdpPort);
  if (!child && !b) return false;

  if (b?.isConnected()) {
    try {
      const cdp = await b.newBrowserCDPSession();
      await Promise.race([cdp.send("Browser.close"), new Promise((r) => setTimeout(r, 2000))]);
    } catch {}
    await b.close().catch(() => {});
  }
  if (child && child.exitCode === null && !child.killed) {
    try {
      child.kill();
    } catch {}
  }
  return true;
}

export async function closeAllManagedBrowsers() {
  await Promise.all([...managedChildren.keys()].map((port) => closeManagedBrowser(port)));
}

// Synchronous last resort for SIGINT/SIGTERM/exit, where async closes may not finish.
export function killManagedBrowsersSync() {
  for (const [port, child] of managedChildren) {
    const timer = idleTimers.get(port);
    if (timer) {
      clearTimeout(timer);
      idleTimers.delete(port);
    }
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill();
      } catch {}
    }
  }
  managedChildren.clear();
}

export async function getBrowser({
  projectUrl = DEFAULT_PROJECT_URL,
  cdpPort = DEFAULT_CDP_PORT,
  profileDir = DEFAULT_PROFILE_DIR,
  headless = process.env.FLOW_IMAGE_HEADLESS !== "0",
} = {}) {
  const cdpUrl = `http://127.0.0.1:${cdpPort}`;
  const cached = browsers.get(cdpPort);
  if (cached?.isConnected()) {
    touchBrowserActivity(cdpPort);
    return cached;
  }

  if (!(await isCdpUp(cdpPort))) {
    mkdirSync(profileDir, { recursive: true });
    const args = [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-mode",
      ...(headless ? ["--headless=new", "--disable-gpu"] : []),
      inEnglish(projectUrl),
    ];
    // Keep Chrome inside the host's process tree so stopping the host kills it too (never detached).
    // unref only lets the event loop drain; it does not move the process out of the tree.
    const child = spawn(chromeExecutable(), args, { stdio: "ignore" });
    child.unref();
    managedChildren.set(cdpPort, child);
    child.once("exit", () => {
      if (managedChildren.get(cdpPort) === child) managedChildren.delete(cdpPort);
    });
    for (let i = 0; i < 40 && !(await isCdpUp(cdpPort)); i++) await new Promise((r) => setTimeout(r, 250));
    if (!(await isCdpUp(cdpPort))) {
      await closeManagedBrowser(cdpPort);
      throw new Error(`Chrome started but CDP port ${cdpPort} never came up.`);
    }
  } else if (!managedChildren.has(cdpPort)) {
    // Reattached to a Chrome already listening on our own port: adopt it so idle-close reaps it too.
    managedChildren.set(cdpPort, null);
  }

  let browser;
  try {
    browser = await chromium.connectOverCDP(cdpUrl);
  } catch (e) {
    if (!/context management is not supported/i.test(String(e))) throw e;
    await fetch(`${cdpUrl}/json/new?${inEnglish(projectUrl)}`, { method: "PUT" }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1500));
    browser = await chromium.connectOverCDP(cdpUrl);
  }
  browser.on("disconnected", () => browsers.delete(cdpPort));
  browsers.set(cdpPort, browser);
  touchBrowserActivity(cdpPort);
  return browser;
}

const pathOf = (url) => {
  try {
    return new URL(url).pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
};

export async function getFlowPage(opts = {}) {
  const projectUrl = opts.projectUrl || DEFAULT_PROJECT_URL;
  const cdpPort = opts.cdpPort ?? DEFAULT_CDP_PORT;
  const b = await getBrowser(opts);
  const ctx = b.contexts()[0];
  if (!ctx) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");

  const only = process.env.FLOW_IMAGE_TAB;
  let page = ctx.pages().find((p) => !p.isClosed() && FLOW_HOSTS.test(p.url()) && (!only || p.url().includes(only)));
  if (only && !page) throw new Error(`No Flow tab whose address contains "${only}" (FLOW_IMAGE_TAB).`);

  if (!page) {
    page = await ctx.newPage();
    await page.goto(inEnglish(projectUrl), { waitUntil: "domcontentloaded" });
  } else if (!/\/about|accounts\.google\.com/.test(page.url()) && projectUrl) {
    const want = pathOf(projectUrl);
    if (want.startsWith("/project/") && pathOf(page.url()) !== want) {
      await page.goto(inEnglish(projectUrl), { waitUntil: "domcontentloaded" });
    }
  }

  if (/^https:\/\/flow\.google\.com\//.test(page.url())) {
    const lang = await page.evaluate(() => document.documentElement.lang).catch(() => "");
    if (lang && !/^en\b/i.test(lang)) {
      await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.documentElement.lang, null, { timeout: 10_000 }).catch(() => {});
      const after = await page.evaluate(() => document.documentElement.lang).catch(() => "");
      if (after && !/^en\b/i.test(after)) {
        throw new Error(`Flow is showing in "${after}" instead of English; add ?hl=en or switch Google account language to English.`);
      }
    }
  }
  touchBrowserActivity(cdpPort);
  return page;
}
