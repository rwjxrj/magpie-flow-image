import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FLOW_ASPECT_RATIOS,
  handleImageFetch,
  imageRoute,
  modelQueryFromId,
  modelSlug,
  parseImageRequest,
  pickAspectRatio,
  pickResolution,
  pickThinkingLevel,
} from "../lib/image-api.js";
import { idleTimeoutMs } from "../lib/chrome.js";
import { highestResolution, matchResolution, newestNanoBanana, sniffImageMime } from "../lib/flow.js";
import plugin, { FlowImagePlugin, _internal } from "../lib/magpie.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

test("icon.png matches package.json magpie.icon byte-for-byte", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const icon = readFileSync(new URL("../icon.png", import.meta.url));
  assert.equal(pkg.magpie.icon.startsWith("data:image/png;base64,"), true);
  assert.equal(Buffer.from(pkg.magpie.icon.split(",")[1], "base64").equals(icon), true);
});

test("imageRoute matches OpenAI /images/generations and /images/edits only", () => {
  assert.equal(imageRoute("flow://local/images/generations"), "generations");
  assert.equal(imageRoute("https://example.com/v1/images/edits/"), "edits");
  assert.equal(imageRoute("flow://local/chat/completions"), null);
});

test("aspect ratio, resolution, thinking level, and model helpers map cleanly", () => {
  assert.equal(pickAspectRatio({ aspect_ratio: "21:9" }), "21:9");
  assert.equal(pickAspectRatio({ size: "1792x1024" }), "16:9");
  assert.equal(pickAspectRatio({ size: "1024x1024" }), "1:1");
  assert.equal(pickAspectRatio({ size: "auto" }), "");
  assert.equal(FLOW_ASPECT_RATIOS.includes("21:9"), true);

  assert.equal(pickResolution({ resolution: "2k" }), "2k");
  assert.equal(pickResolution({ quality: "hd" }), "2k");
  assert.equal(pickResolution({ quality: "standard" }), "1k");

  assert.equal(pickThinkingLevel({ thinking_level: "High" }), "High");
  assert.equal(pickThinkingLevel({ reasoning_effort: "low" }), "low");
  assert.equal(pickThinkingLevel({}, { "x-magpie-effort": "medium" }), "medium");

  assert.equal(newestNanoBanana(["Nano Banana 2 Lite", "Nano Banana 2.1", "Nano Banana 3"]), 2);
  assert.equal(highestResolution(["1k", "2k", "4k"]), 2);
  assert.equal(matchResolution("2", ["1k", "2k"]), "2k");
  assert.equal(matchResolution("highest", ["1k", "2k"]), "2k");
  assert.equal(modelSlug("🍌 Nano Banana 3"), "nano-banana-3");
  assert.equal(
    modelQueryFromId("flow-image/nano-banana-3", { "nano-banana-3": { options: { flowModel: "🍌 Nano Banana 3" } } }),
    "🍌 Nano Banana 3",
  );
});

test("parseImageRequest handles JSON and multipart/form-data with reference images", async () => {
  const dataUrl = `data:image/png;base64,${TINY_PNG.toString("base64")}`;
  const jsonReq = await parseImageRequest("generations", "flow://local/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-effort": "high" },
    body: JSON.stringify({
      model: "nano-banana-3",
      prompt: "Luffy and Zoro on deck",
      n: 2,
      size: "1792x1024",
      resolution: "2k",
      reference_images: [dataUrl],
    }),
  });
  assert.equal(jsonReq.prompt, "Luffy and Zoro on deck");
  assert.equal(jsonReq.n, 2);
  assert.equal(jsonReq.aspectRatio, "16:9");
  assert.equal(jsonReq.resolution, "2k");
  assert.equal(jsonReq.thinkingLevel, "high");
  assert.equal(jsonReq.references.length, 1);
  assert.equal(jsonReq.references[0].mimeType, "image/png");

  const form = new FormData();
  form.set("prompt", "relight scene");
  form.set("image", new Blob([TINY_PNG], { type: "image/png" }), "ref.png");
  const multiReq = await parseImageRequest("edits", "flow://local/images/edits", {
    method: "POST",
    body: form,
  });
  assert.equal(multiReq.references.length, 1);

  await assert.rejects(
    () =>
      parseImageRequest("edits", "flow://local/images/edits", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "edit without image" }),
      }),
    /at least one reference image/i,
  );
});

test("handleImageFetch returns OpenAI Images JSON and saves files only to the configured saveDir", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "magpie-flow-test-"));
  const ignoredDir = join(tempDir, "from-request");
  try {
    let seenParams;
    const res = await handleImageFetch(
      "generations",
      "flow://local/images/generations",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "flow-image/nano-banana-3",
          prompt: "sunset pirate ship",
          aspect_ratio: "16:9",
          resolution: "2k",
          thinking_level: "High",
          download_quality: "original",
          output_dir: ignoredDir,
        }),
      },
      {
        modelCatalog: { "nano-banana-3": { options: { flowModel: "🍌 Nano Banana 3" } } },
        saveDir: tempDir,
        generate: async (params) => {
          seenParams = params;
          return { images: [{ bytes: TINY_PNG, mimeType: "image/png" }], credits: 0 };
        },
      },
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data.length, 1);
    assert.equal(body.data[0].b64_json, TINY_PNG.toString("base64"));
    assert.equal(body.data[0].media_type, "image/png");
    assert.ok(body.data[0].file_path.startsWith(tempDir));
    assert.equal(body.data[0].file_path.includes("from-request"), false);
    assert.equal(existsSync(ignoredDir), false);
    assert.equal(sniffImageMime(readFileSync(body.data[0].file_path)), "image/png");
    assert.equal(seenParams.model, "🍌 Nano Banana 3");
    assert.equal(seenParams.resolution, "2k");
    assert.equal(seenParams.thinkingLevel, "High");

    // Without a plugin saveDir, a request's output_dir must not write anything.
    const noSave = await handleImageFetch(
      "generations",
      "flow://local/images/generations",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "no save", output_dir: ignoredDir }),
      },
      { generate: async () => ({ images: [{ bytes: TINY_PNG, mimeType: "image/png" }], credits: 0 }) },
    );
    const noSaveBody = await noSave.json();
    assert.equal(noSave.status, 200);
    assert.equal(noSaveBody.data[0].file_path, undefined);
    assert.equal(existsSync(ignoredDir), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Magpie plugin hooks register image-capable provider and models", async () => {
  assert.equal(plugin.id, _internal.PROVIDER);
  const hooks = await FlowImagePlugin({});
  const cfg = {};
  await hooks.config(cfg);
  const p = cfg.provider[_internal.PROVIDER];
  assert.equal(p.npm, "@ai-sdk/openai-compatible");
  assert.deepEqual(p.models["nano-banana-3"].modalities, { input: ["text", "image"], output: ["image"] });

  const catalog = await hooks.provider.models(p, {});
  assert.equal(catalog["nano-banana-3"].capabilities.output.image, true);
  assert.equal(catalog["nano-banana-3"].capabilities.output.text, false);

  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "https://flow.google.com/project/abc" }));
  const badRes = await loader.fetch("flow://local/chat/completions", { method: "POST", body: "{}" });
  assert.equal(badRes.status, 400);
});

test("idleTimeoutMs defaults to 10 minutes and sleeping usage/models never launch Chrome", async () => {
  const prevMs = process.env.FLOW_IMAGE_IDLE_MS;
  delete process.env.FLOW_IMAGE_IDLE_MS;
  try {
    assert.equal(idleTimeoutMs(), 600_000);
    process.env.FLOW_IMAGE_IDLE_MS = "1500";
    assert.equal(idleTimeoutMs(), 1500);
  } finally {
    if (prevMs === undefined) delete process.env.FLOW_IMAGE_IDLE_MS;
    else process.env.FLOW_IMAGE_IDLE_MS = prevMs;
  }

  const hooks = await FlowImagePlugin({}, { cdpPort: 59991 });
  const cfg = {};
  await hooks.config(cfg);
  const models = await hooks.provider.models(cfg.provider[_internal.PROVIDER], {
    auth: { type: "api", key: "https://flow.google.com/", metadata: { cdpPort: 59991 } },
  });
  assert.ok(models["nano-banana-3"]);

  const usage = await hooks.auth.usage(async () => ({
    type: "api",
    key: "https://flow.google.com/",
    metadata: { cdpPort: 59991 },
  }));
  assert.deepEqual(usage.windows, []);
  assert.match(usage.error, /休眠/);
});

test("OpenCode 1.x (opencode.mjs) and 2.x (opencode2.mjs) plugin entrypoints match Magpie community contract", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const v1 = await import(new URL(`../${pkg.main}`, import.meta.url).href);
  const fns = Object.values(v1).filter((v) => typeof v === "function");
  assert.equal(fns.length, 1);
  assert.equal(Object.keys(v1).every((k) => typeof v1[k] === "function"), true);

  const entry2 = pkg.exports["."];
  const v2 = await import(new URL(`../${entry2}`, import.meta.url).href);
  assert.equal(typeof v2.default?.id, "string");
  assert.equal(typeof v2.default?.setup, "function");
});
