import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CDP_PORT, DEFAULT_PROJECT_URL, getFlowPage, HOME_DIR, inEnglish, setPortBusyChecker, touchBrowserActivity } from "./chrome.js";

const LEGACY_MODEL = /^\s*(nano banana( 2)?|latest)?\s*$/i;
const POLICY = /polic|prominent|public figure|celebrit|violat|safety|guideline/i;
const DOWNLOAD_DIR = join(HOME_DIR, "downloads");
const CACHE_FILE = join(HOME_DIR, "magpie-cache.json");

export function readFlowCache(key = DEFAULT_PROJECT_URL) {
  try {
    if (!existsSync(CACHE_FILE)) return {};
    const all = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
    return all?.[key] ?? {};
  } catch {
    return {};
  }
}

export function writeFlowCache(key = DEFAULT_PROJECT_URL, patch = {}) {
  try {
    mkdirSync(HOME_DIR, { recursive: true });
    let all = {};
    if (existsSync(CACHE_FILE)) {
      try { all = JSON.parse(readFileSync(CACHE_FILE, "utf8")) || {}; } catch {}
    }
    all[key] = { ...(all[key] ?? {}), ...patch, updatedAt: new Date().toISOString() };
    writeFileSync(CACHE_FILE, JSON.stringify(all, null, 2));
  } catch {}
}

const locks = new Map();
const activeCounts = new Map();
export function withBrowserLock(cdpPort = DEFAULT_CDP_PORT, fn) {
  setPortBusyChecker(cdpPort, () => (activeCounts.get(cdpPort) ?? 0) > 0);
  const prev = locks.get(cdpPort) ?? Promise.resolve();
  const next = prev.then(
    async () => {
      activeCounts.set(cdpPort, (activeCounts.get(cdpPort) ?? 0) + 1);
      try {
        return await fn();
      } finally {
        activeCounts.set(cdpPort, Math.max(0, (activeCounts.get(cdpPort) ?? 1) - 1));
        touchBrowserActivity(cdpPort);
      }
    },
    async () => {
      activeCounts.set(cdpPort, (activeCounts.get(cdpPort) ?? 0) + 1);
      try {
        return await fn();
      } finally {
        activeCounts.set(cdpPort, Math.max(0, (activeCounts.get(cdpPort) ?? 1) - 1));
        touchBrowserActivity(cdpPort);
      }
    },
  );
  locks.set(cdpPort, next.then(() => undefined, () => undefined));
  return next;
}

const settingsTrigger = (p) => p.getByRole("button", { name: "Settings trigger" });
const composerBox = (p) => p.locator("flow-project-page flow-prompt-box .ProseMirror").first();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const visible = (l, ms = 300) => l.waitFor({ state: "visible", timeout: ms }).then(() => true, () => false);

export function newestNanoBanana(names) {
  const ver = (n) => /nano banana\s+(\d+(?:\.\d+)*)/i.exec(n)?.[1]?.split(".").map(Number);
  let best = -1;
  names.forEach((n, i) => {
    const v = ver(n);
    if (!v || /\blite\b/i.test(n)) return;
    const b = best < 0 ? undefined : ver(names[best]);
    if (!b || v.some((x, k) => x !== (b[k] ?? 0) && v.slice(0, k).every((y, j) => y === (b[j] ?? 0)) && x > (b[k] ?? 0))) best = i;
  });
  return best;
}

export function highestResolution(resolutions) {
  let best = -1;
  let bestNum = -1;
  resolutions.forEach((r, i) => {
    const n = Number(/^(\d+)k$/i.exec(String(r).trim())?.[1] ?? NaN);
    if (!Number.isNaN(n) && n > bestNum) {
      bestNum = n;
      best = i;
    }
  });
  return best;
}

export function matchResolution(requested, available) {
  const clean = String(requested ?? "").trim().toLowerCase();
  if (/^(highest|max|latest)$/.test(clean)) {
    const idx = highestResolution(available);
    return idx >= 0 ? available[idx] : undefined;
  }
  const normalized = /^\d+$/.test(clean) ? `${clean}k` : clean;
  return available.find((r) => r.trim().toLowerCase() === normalized);
}

export function sniffImageMime(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString("latin1") === "PNG") return "image/png";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (buf.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return "application/zip";
  return null;
}

const EXT_BY_MIME = { "image/jpeg": ".jpeg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "application/zip": ".zip" };

async function dismissOverlays(page) {
  const dirty = await page.evaluate(() => ({
    modal: !!document.querySelector("flow-change-log-modal"),
    backdrop: document.querySelectorAll(".cdk-overlay-backdrop-showing").length,
    agentPanel: !!document.querySelector("flow-agent-panel .agent-panel-header"),
  }));
  if (!dirty.modal && !dirty.backdrop && !dirty.agentPanel) return;

  const back = page.getByRole("button", { name: "Back to project" });
  if (await visible(back, 200)) await back.click().catch(() => {});

  if (dirty.modal) {
    const modal = page.locator("flow-change-log-modal");
    const start = modal.getByRole("button", { name: "Get started" });
    const slides = modal.frameLocator("iframe");
    for (let i = 0; i < 15 && !(await start.isEnabled().catch(() => false)); i++) {
      const next = slides.getByRole("button", { name: "Next" }).locator("visible=true").first();
      if (await next.count().catch(() => 0)) await next.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(300);
    }
    if (await start.isEnabled().catch(() => false)) await start.click().catch(() => {});
    else await page.keyboard.press("Escape").catch(() => {});
    await modal.waitFor({ state: "detached", timeout: 4000 }).catch(() => {});
  }

  if (dirty.agentPanel) {
    await page.locator("flow-agent-panel .agent-panel-header").getByRole("button", { name: "Close", exact: true }).click().catch(() => {});
  }
  await page.keyboard.press("Escape").catch(() => {});
  const closePanel = page.getByRole("button", { name: "Close account panel" });
  if (await visible(closePanel, 200)) await closePanel.click().catch(() => {});

  const showing = page.locator(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
  for (let i = 0; i < 4 && (await showing.count().catch(() => 0)); i++) {
    await showing.last().click({ force: true, timeout: 2000 }).catch(() => {});
  }
}

async function prepProjectPage(page) {
  await dismissOverlays(page);
  const root = page.url().match(/^https:\/\/[^/]+\/project\/[0-9a-f-]{36}/)?.[0];
  if (root && new URL(page.url()).pathname.replace(/\/+$/, "") !== new URL(root).pathname) {
    await page.goto(inEnglish(root), { waitUntil: "domcontentloaded" });
  }
  const allMedia = page.locator("flow-project-page").getByRole("button", { name: "All media", exact: true });
  if ((await visible(allMedia, 200)) && (await allMedia.getAttribute("aria-pressed").catch(() => null)) !== "true") {
    await allMedia.click().catch(() => {});
  }
  await page.evaluate(() => document.querySelectorAll(".page-container").forEach((e) => (e.scrollTop = 0)));
}

export async function ensureInProject(page) {
  if (/\/project\//.test(page.url()) || /\/about|accounts\.google\.com/.test(page.url())) return;
  const existing = page.locator('a[href*="/project/"]').first();
  const createBtn = page.getByRole("button", { name: /new project/i }).first();
  await Promise.race([
    existing.waitFor({ state: "visible", timeout: 10_000 }),
    createBtn.waitFor({ state: "visible", timeout: 10_000 }),
  ]).catch(() => {});
  if (await visible(existing, 200)) await existing.click();
  else if (await visible(createBtn, 200)) await createBtn.click();
  else return;
  await page.waitForURL(/\/project\/[0-9a-f-]{36}/, { timeout: 30_000 }).catch(() => {});
}

function assertSignedIn(page, projectUrl) {
  const url = page.url();
  const signedIn = !/\/about|accounts\.google\.com/.test(url);
  const inProject = /\/project\//.test(url);
  if (!signedIn) return { url, signedIn, inProject, hint: "Google Flow is not signed in. Sign in through Magpie plugin login." };
  if (!inProject) return { url, signedIn, inProject, hint: `Signed in, but could not open a Flow project from ${projectUrl}` };
  return { url, signedIn, inProject };
}

async function readPopoverGroups(page) {
  return page.locator(".cdk-overlay-pane:has(.credit-cost-label)").evaluate((el) => {
    const groups = [...el.querySelectorAll('[role="radiogroup"]')].map((g) =>
      [...g.querySelectorAll('[role="radio"]')].map((r) => ({
        text: (r.textContent ?? "").replace(/\s+/g, " ").trim(),
        checked: r.getAttribute("aria-checked") === "true",
      })),
    );
    const out = { resolutions: [], thinking_levels: [], variants: [], aspect_ratios: [], active: {} };
    for (const opts of groups) {
      const texts = opts.map((o) => o.text).filter(Boolean);
      const checked = opts.find((o) => o.checked)?.text;
      if (!texts.length) continue;
      if (texts.some((t) => /^(image|videocam)?\s*(image|video)$/i.test(t))) continue;
      if (texts.every((t) => /^\d+k$/i.test(t))) {
        out.resolutions = texts;
        out.active.resolution = checked;
      } else if (texts.every((t) => /^x\d+$/i.test(t))) {
        out.variants = texts;
        out.active.variants = checked;
      } else if (texts.every((t) => /^\d+:\d+$/.test(t))) {
        out.aspect_ratios = texts;
        out.active.aspect_ratio = checked;
      } else {
        out.thinking_levels = texts;
        out.active.thinking_level = checked;
      }
    }
    return out;
  });
}

async function openSettingsPopover(page) {
  const classic = page.getByRole("radio", { name: "Image", exact: true });
  const xRadio = page.locator(".cdk-overlay-pane").getByRole("radio", { name: /^x[1-4]$/ }).first();
  if (!(await visible(classic, 100)) && !(await visible(xRadio, 100))) {
    await settingsTrigger(page).click();
    await Promise.race([classic.waitFor({ state: "visible", timeout: 3000 }), xRadio.waitFor({ state: "visible", timeout: 3000 })]).catch(() => {});
  }
}

async function closeSettingsPopover(page) {
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press("Escape");
  if (await page.locator(".cdk-overlay-pane:has(.credit-cost-label)").count()) await settingsTrigger(page).click().catch(() => {});
}

export async function discoverImageOptions(page) {
  await openSettingsPopover(page);
  try {
    const imgRadio = page.getByRole("radio", { name: "Image", exact: true }).first();
    if ((await visible(imgRadio, 200)) && !(await imgRadio.isChecked())) await imgRadio.click();
    const groups = await readPopoverGroups(page);

    let models = [];
    let activeModel;
    const modelBtn = page.getByRole("button", { name: "Select model family" });
    if (await visible(modelBtn, 200)) {
      activeModel = (await modelBtn.innerText()).replace(/\s*arrow_drop_down\s*$/i, "").replace(/\s+/g, " ").trim();
      await modelBtn.click();
      const items = page.getByRole("menuitem");
      if (await visible(items.first(), 2500)) {
        models = (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
      }
      await page.keyboard.press("Escape");
    } else {
      const shown = (await settingsTrigger(page).innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      if (shown) activeModel = shown;
    }

    let aspectRatios = groups.aspect_ratios;
    let activeAspect = groups.active.aspect_ratio;
    const aspectBtn = page.getByRole("button", { name: /^Aspect ratio:/ }).first();
    if (await visible(aspectBtn, 200)) {
      activeAspect = (await aspectBtn.getAttribute("aria-label"))?.replace(/^Aspect ratio:\s*/, "").trim();
      await aspectBtn.click();
      const items = page.getByRole("menuitemradio");
      if (await visible(items.first(), 2500)) {
        aspectRatios = (await items.allInnerTexts()).map((t) => t.trim().split(/\s+/)[0]).filter(Boolean);
      }
      await page.keyboard.press("Escape");
    }

    return {
      models,
      aspect_ratios: aspectRatios,
      resolutions: groups.resolutions,
      thinking_levels: groups.thinking_levels,
      variants: groups.variants,
      active: { model: activeModel, aspect_ratio: activeAspect, resolution: groups.active.resolution, thinking_level: groups.active.thinking_level, variants: groups.active.variants },
    };
  } finally {
    await closeSettingsPopover(page);
  }
}

export async function getFlowState({ detailed = false, ...conn } = {}) {
  const projectUrl = conn.projectUrl || DEFAULT_PROJECT_URL;
  const page = await getFlowPage(conn);
  await ensureInProject(page);
  const state = assertSignedIn(page, projectUrl);
  if (!state.signedIn || !state.inProject || !detailed) return state;

  await dismissOverlays(page);
  state.plan = await page.getByRole("button", { name: "Account details" }).innerText().then((t) => t.trim().split("\n")[0], () => undefined);
  state.composer = await settingsTrigger(page).innerText().then((t) => t.replace(/\s+/g, " ").trim(), () => undefined);
  await page.getByRole("button", { name: "Account details" }).click({ timeout: 4000 });
  try {
    const link = page.getByRole("link", { name: /Google Flow credits/ });
    await link.waitFor({ state: "visible", timeout: 4000 });
    const n = Number((await link.innerText()).replace(/,/g, "").match(/\d+/)?.[0] ?? NaN);
    if (!Number.isNaN(n)) state.credits_remaining = n;
  } finally {
    await dismissOverlays(page);
  }
  state.options = await discoverImageOptions(page).catch(() => undefined);
  writeFlowCache(projectUrl, {
    ...(state.options ? { options: state.options } : {}),
    usage: { plan: state.plan, credits_remaining: state.credits_remaining },
  });
  return state;
}

async function applySettings(page, params, direct) {
  await openSettingsPopover(page);
  const pickRadio = async (name) => {
    const r = page.getByRole("radio", { name, exact: true }).first();
    if (!(await visible(r, 1500))) throw new Error(`Flow has no "${name}" option for the current mode/model.`);
    if (!(await r.isChecked())) await r.click();
  };
  if (!direct) await pickRadio("Image");

  const model = LEGACY_MODEL.test(params.model ?? "") ? "latest" : params.model;
  const modelBtn = page.getByRole("button", { name: "Select model family" });
  if (await visible(modelBtn, 200)) {
    const cur = (await modelBtn.innerText()).toLowerCase();
    if (model === "latest" || !cur.includes(model.toLowerCase())) {
      await modelBtn.click();
      const items = page.getByRole("menuitem");
      await items.first().waitFor({ state: "visible", timeout: 4000 });
      const names = (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
      const idx = model === "latest" ? newestNanoBanana(names) : names.findIndex((n) => n.toLowerCase().includes(model.toLowerCase()));
      if (idx < 0 || (model === "latest" && cur.includes(names[idx].toLowerCase()))) {
        await page.keyboard.press("Escape");
        if (idx < 0 && model !== "latest") throw new Error(`Model "${model}" not found. Available: ${names.join(", ")}`);
      } else {
        await items.nth(idx).click();
      }
    }
  } else if (model !== "latest") {
    const shown = (await settingsTrigger(page).innerText().catch(() => "")).toLowerCase();
    if (!shown.includes(model.toLowerCase())) throw new Error(`Flow offers no model choice here (currently "${shown}").`);
  }

  if (params.aspectRatio) {
    const aspectBtn = page.getByRole("button", { name: /^Aspect ratio:/ }).first();
    if (await visible(aspectBtn, 200)) {
      const cur = (await aspectBtn.getAttribute("aria-label"))?.replace(/^Aspect ratio:\s*/, "").trim();
      if (cur !== params.aspectRatio) {
        await aspectBtn.click();
        const item = page.getByRole("menuitemradio", { name: new RegExp(`^${escapeRe(params.aspectRatio)}(\\s|$)`) }).first();
        if (!(await visible(item, 3000))) {
          const offered = (await page.getByRole("menuitemradio").allInnerTexts().catch(() => [])).map((t) => t.trim().split(/\s+/)[0]).filter(Boolean);
          await page.keyboard.press("Escape");
          throw new Error(`Flow does not support aspect ratio ${params.aspectRatio}. Live options: ${offered.join(", ")}`);
        }
        await item.click();
      }
    } else {
      await pickRadio(params.aspectRatio);
    }
  }

  if (params.resolution || params.thinkingLevel) {
    const groups = await readPopoverGroups(page);
    if (params.resolution) {
      if (!groups.resolutions.length) throw new Error("Flow exposes no resolution options for this model/mode.");
      const target = matchResolution(params.resolution, groups.resolutions);
      if (!target) throw new Error(`Resolution "${params.resolution}" is unavailable. Live options: ${groups.resolutions.join(", ")}`);
      await pickRadio(target);
    }
    if (params.thinkingLevel) {
      if (!groups.thinking_levels.length) throw new Error("Flow exposes no Thinking level options for this model/mode.");
      const want = params.thinkingLevel.trim().toLowerCase();
      const target = groups.thinking_levels.find((t) => t.toLowerCase() === want);
      if (!target) throw new Error(`Thinking level "${params.thinkingLevel}" is unavailable. Live options: ${groups.thinking_levels.join(", ")}`);
      await pickRadio(target);
    }
  }

  await pickRadio(`x${params.n ?? 1}`);
  const quote = page.getByRole("link", { name: /^\d[\d,]*\s+credits?$/ }).first();
  await quote.waitFor({ state: "visible", timeout: 3000 });
  const cost = Number((await quote.innerText()).replace(/,/g, "").match(/\d+/)?.[0] ?? NaN);
  await closeSettingsPopover(page);
  if (Number.isNaN(cost)) throw new Error("Could not read credit cost from Flow.");
  return cost;
}

async function uploadAndAttachRefs(page, refBuffers, direct) {
  const uploaded = [];
  const jobTag = Math.random().toString(36).slice(2, 8);
  const dir = mkdtempSync(join(tmpdir(), "magpie-flow-ref-"));
  try {
    for (const [i, ref] of refBuffers.entries()) {
      const name = `fm-${jobTag}-r${i + 1}${ref.ext || ".png"}`;
      const staged = join(dir, name);
      writeFileSync(staged, ref.bytes);
      const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
      const menu = page.getByRole("button", { name: "Add media menu" });
      if (await visible(menu, 200)) {
        await menu.click();
        await page.getByRole("menuitem", { name: "Upload", exact: true }).click();
      } else {
        await page.getByRole("button", { name: "Add ingredients to the prompt box" }).click({ timeout: 5000 });
        await page.getByRole("button", { name: "Upload media", exact: true }).click({ timeout: 5000 });
      }
      await (await chooser).setFiles(staged);
      const tile = page.locator(`flow-grid-tile-container[aria-label="${name.replace(/"/g, '\\"')}"]:has([data-media-id])`).first();
      await tile.waitFor({ state: "attached", timeout: 90_000 });
      if (await visible(page.getByRole("button", { name: "Upload media", exact: true }), 200)) await page.keyboard.press("Escape");
      uploaded.push(name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  if (direct) {
    const remove = page.getByRole("button", { name: "Remove command" });
    if (await visible(remove, 200)) await remove.click();
    await composerBox(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("/");
    const opt = page.getByRole("listbox", { name: "Commands" }).getByRole("option", { name: /^\/image\b/ });
    await opt.waitFor({ state: "visible", timeout: 4000 });
    await opt.click();
    await remove.waitFor({ state: "visible", timeout: 4000 });
  }

  const opener = page.getByRole("button", { name: "Add ingredients to the prompt box" });
  const list = page.getByRole("listbox", { name: "Asset list" });
  for (const name of uploaded) {
    await opener.click();
    await list.waitFor({ state: "visible", timeout: 6000 });
    const allTab = page.getByRole("tab", { name: "All", exact: true });
    if ((await visible(allTab, 200)) && (await allTab.getAttribute("aria-selected")) !== "true") await allTab.click();
    let option = list.getByRole("option", { name: new RegExp(`^${escapeRe(name)}`, "i") }).first();
    if (!(await visible(option, 800))) {
      for (const tab of ["Uploads", "Characters", "Avatars"]) {
        const t = page.getByRole("tab", { name: tab, exact: true });
        if (!(await visible(t, 200))) continue;
        await t.click();
        option = list.getByRole("option", { name: new RegExp(`^${escapeRe(name)}`, "i") }).first();
        if (await visible(option, 1000)) break;
      }
    }
    await option.waitFor({ state: "visible", timeout: 8000 });
    await option.click();
    const add = page.getByRole("button", { name: "Add to prompt", exact: true });
    if (await visible(add, 600)) await add.click().catch(() => {});
    await list.waitFor({ state: "hidden", timeout: 6000 });
  }
  if (uploaded.length) {
    const attached = await page.getByRole("button", { name: "Ingredient" }).count();
    if (attached < uploaded.length) throw new Error(`Only ${attached} of ${uploaded.length} reference image(s) attached; nothing was generated.`);
  }
}

async function readGridSnapshot(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("flow-grid-tile-container")].map((t) => {
      const img = t.querySelector("img");
      const media = t.querySelector("img[data-media-id], video[data-media-id], img[src], video[src]");
      const src = media?.getAttribute("src") ?? "";
      const id = media?.getAttribute("data-media-id") || src.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0] || "";
      const label = t.getAttribute("aria-label") ?? "";
      const text = t.innerText ?? "";
      return {
        id: id || (label ? `title:${label}` : ""),
        label,
        isImage: !!t.querySelector("flow-image-tile") && !t.querySelector("flow-collection-tile"),
        isError: !!t.querySelector("flow-error-tile"),
        errorText: t.querySelector("flow-error-tile .error-message-text")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
        pct: text.match(/\d+%/)?.[0] ?? "",
        ready: !!img && img.complete && img.naturalWidth > 0 && !!img.src,
      };
    }),
  );
}

const tileLocator = (page, id) =>
  page
    .locator(
      id.startsWith("title:")
        ? `flow-grid-tile-container[aria-label="${id.slice(6).replace(/"/g, '\\"')}"]`
        : `flow-grid-tile-container:has([data-media-id="${id}"]), flow-grid-tile-container:has([src*="${id}"])`,
    )
    .first();

async function fetchOriginalBuffer(page, tile) {
  const src = await tile.locator("img").first().getAttribute("src").catch(() => null);
  if (!src || !src.includes("flow.google.com/asb/")) return null;
  const base = src.split("?")[0];
  const fullUrl = /=[^=/]+$/.test(base) ? base.replace(/=[^=/]+$/, "=s0") : `${base}=s0`;
  const b64 = await page.evaluate(async (u) => {
    const r = await fetch(u);
    if (!r.ok) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }, fullUrl);
  if (!b64) return null;
  const bytes = Buffer.from(b64, "base64");
  return [{ bytes, mimeType: sniffImageMime(bytes) ?? "image/jpeg" }];
}

async function downloadBufferViaMenu(page, tile, quality) {
  mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: DOWNLOAD_DIR, eventsEnabled: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const before = new Set(readdirSync(DOWNLOAD_DIR));
        await tile.scrollIntoViewIfNeeded();
        await tile.hover();
        const more = tile.getByRole("button", { name: "More options" });
        if (await visible(more, 2000)) await more.click();
        else await tile.click({ button: "right" });

        const dlItem = page.getByRole("menuitem", { name: "Download", exact: true });
        if (!(await visible(dlItem, 5000))) throw new Error("Flow's tile menu did not open.");
        await dlItem.hover();
        const orig = page.getByRole("menuitem", { name: /original/i }).first();
        if (await visible(orig, 2500)) {
          const enabled = '[role="menuitem"]:not([aria-disabled="true"]):not([disabled])';
          const up =
            quality === "4k" || quality === "8k"
              ? page.locator(enabled).filter({ hasText: new RegExp(`\\b${quality}\\b`, "i") }).first()
              : page.locator(enabled).filter({ hasText: /upscaled/i }).first();
          if (quality !== "original") {
            if (!(await visible(up, 300))) throw new Error(`Download quality "${quality}" is not available or disabled on this tile.`);
            await up.click();
          } else {
            await orig.click();
          }
        } else {
          await dlItem.click();
        }

        const deadline = Date.now() + (quality === "original" ? 120_000 : 600_000);
        const sizes = new Map();
        let downloaded = "";
        while (Date.now() < deadline && !downloaded) {
          await page.waitForTimeout(150);
          for (const f of readdirSync(DOWNLOAD_DIR)) {
            if (before.has(f) || f.endsWith(".crdownload") || f.startsWith(".")) continue;
            const p = join(DOWNLOAD_DIR, f);
            const sz = statSync(p).size;
            if (sz > 0 && sizes.get(p) === sz) {
              downloaded = p;
              break;
            }
            sizes.set(p, sz);
          }
        }
        if (!downloaded) throw new Error("Download timed out in Flow download directory.");
        await page.keyboard.press("Escape").catch(() => {});

        const { readFileSync } = await import("node:fs");
        const raw = readFileSync(downloaded);
        const mime = sniffImageMime(raw);
        if (mime !== "application/zip") {
          unlinkSync(downloaded);
          return [{ bytes: raw, mimeType: mime ?? "image/jpeg" }];
        }
        const work = mkdtempSync(join(tmpdir(), "magpie-flow-zip-"));
        try {
          try { execFileSync("tar", ["-xf", downloaded, "-C", work], { stdio: "ignore" }); }
          catch { execFileSync("unzip", ["-o", "-q", downloaded, "-d", work], { stdio: "ignore" }); }
          unlinkSync(downloaded);
          const out = [];
          const walk = (d) => {
            for (const f of readdirSync(d).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
              if (f.startsWith(".") || f === "__MACOSX") continue;
              const p = join(d, f);
              if (statSync(p).isDirectory()) walk(p);
              else {
                const bytes = readFileSync(p);
                out.push({ bytes, mimeType: sniffImageMime(bytes) ?? "image/jpeg" });
              }
            }
          };
          walk(work);
          return out;
        } finally {
          rmSync(work, { recursive: true, force: true });
        }
      } catch (err) {
        await page.keyboard.press("Escape").catch(() => {});
        if (attempt === 2) throw err;
        await page.waitForTimeout(500);
      }
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
  return [];
}

/** Runs one complete Google Flow generation and returns in-memory image buffers + credits spent. */
export async function generateFlowImages(params, signal) {
  const projectUrl = params.projectUrl || DEFAULT_PROJECT_URL;
  return withBrowserLock(params.cdpPort ?? DEFAULT_CDP_PORT, async () => {
    if (signal?.aborted) throw new Error("Request aborted.");
    const page = await getFlowPage(params);
    await ensureInProject(page);
    const state = assertSignedIn(page, projectUrl);
    if (!state.signedIn) throw Object.assign(new Error(state.hint), { signIn: "expired", statusCode: 401 });
    if (!state.inProject) throw new Error(state.hint);

    await prepProjectPage(page);
    const direct = await page.getByRole("textbox", { name: /for direct prompting/ }).isVisible().catch(() => false);
    if (!direct) {
      const agent = page.getByRole("button", { name: /^(Flow )?Agent$/ });
      if ((await agent.getAttribute("aria-pressed").catch(() => null)) === "true") await agent.click().catch(() => {});
    }
    const clear = page.getByRole("button", { name: "Clear prompt" });
    if (await visible(clear, 150)) await clear.click();

    const beforeIds = new Set((await readGridSnapshot(page)).map((t) => t.id).filter(Boolean));
    if (params.references?.length) await uploadAndAttachRefs(page, params.references, direct);
    else if (direct) {
      const remove = page.getByRole("button", { name: "Remove command" });
      if (await visible(remove, 150)) await remove.click();
    }

    const credits = await applySettings(page, params, direct);
    const maxCredits = params.maxCredits ?? 20;
    if (credits > maxCredits) {
      throw Object.assign(new Error(`Flow quotes ${credits} credits, above max_credits=${maxCredits}. Nothing was generated.`), { statusCode: 400, noRetry: true });
    }

    await composerBox(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(params.prompt.replace(/\s*\n+\s*/g, " ").trim());

    const start = page.getByRole("button", { name: "Start generation" });
    if (!(await start.isEnabled())) throw new Error("Flow's Start generation button is disabled; prompt or inputs were not accepted.");
    await start.click();

    const deadline = Date.now() + 180_000;
    let retriesLeft = params.retries ?? 1;
    let ids = [];
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("Request aborted.");
      await page.waitForTimeout(250);
      const tiles = await readGridSnapshot(page);
      const fresh = tiles.filter((t) => t.id && !beforeIds.has(t.id) && !t.label.startsWith("fm-") && t.isImage && !t.pct && t.ready);
      ids = [...new Set(fresh.map((t) => t.id))];
      if (ids.length >= (params.n ?? 1)) {
        ids = ids.slice(0, params.n ?? 1);
        break;
      }
      if (tiles.slice(0, 8).some((t) => t.pct)) continue;

      const firstOld = tiles.findIndex((t) => t.id && beforeIds.has(t.id));
      const newErrors = (firstOld >= 0 ? tiles.slice(0, firstOld) : tiles).filter((t) => t.isError);
      if (!newErrors.length) continue;

      const reason = newErrors[0]?.errorText || "unknown error";
      if (POLICY.test(reason)) {
        throw Object.assign(new Error(`Flow refused generation on policy grounds: "${reason}".`), { statusCode: 400, noRetry: true });
      }
      if (retriesLeft > 0) {
        retriesLeft--;
        const retryBtn = page.locator("flow-grid-tile-container:has(flow-error-tile)").first().getByRole("button", { name: "Retry" });
        if (await visible(retryBtn, 1000)) {
          await retryBtn.click().catch(() => {});
          await page.waitForTimeout(500);
          continue;
        }
      }
      if (ids.length) break;
      throw new Error(`Flow failed image generation ("${reason}"). Nothing was charged.`);
    }
    if (!ids.length) throw new Error("Timed out waiting for Flow image generation.");

    const quality = params.downloadQuality ?? "original";
    const images = [];
    if (quality === "original") {
      const batch = await Promise.all(
        ids.map(async (id) => {
          const tile = tileLocator(page, id);
          return (await fetchOriginalBuffer(page, tile).catch(() => null)) ?? downloadBufferViaMenu(page, tile, quality);
        }),
      );
      images.push(...batch.flat());
    } else {
      for (const id of ids) images.push(...(await downloadBufferViaMenu(page, tileLocator(page, id), quality)));
    }
    return { images, credits };
  });
}
