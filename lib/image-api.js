import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { generateFlowImages, sniffImageMime } from "./flow.js";

const MAX_REFERENCE_IMAGES = 3;
const MAX_DRAWINGS = 4;
const MAX_REFERENCE_BYTES = 32 * 1024 * 1024;
const EXT_BY_MIME = { "image/jpeg": ".jpeg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" };
export const FLOW_ASPECT_RATIOS = ["21:9", "16:9", "4:3", "3:2", "5:4", "4:1", "8:1", "9:16", "3:4", "2:3", "4:5", "1:4", "1:8", "1:1"];

export class ImageApiError extends Error {
  constructor(statusCode, message, opts = {}) {
    super(message);
    this.statusCode = statusCode;
    this.noRetry = Boolean(opts.noRetry);
    this.signIn = opts.signIn;
  }
}

export function imageRoute(requestUrl) {
  try {
    const pathname = new URL(String(requestUrl || ""), "http://local").pathname;
    if (/\/images\/generations\/?$/i.test(pathname)) return "generations";
    if (/\/images\/edits\/?$/i.test(pathname)) return "edits";
    return null;
  } catch {
    return null;
  }
}

export function pickAspectRatio(fields = {}) {
  const raw = String(fields.aspect_ratio || fields.size || "").trim();
  if (!raw || /^(?:auto|adaptive|default)$/i.test(raw)) return "";
  if (/^\d+:\d+$/.test(raw)) return raw;

  const dims = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(raw);
  if (!dims) return "";
  const w = Number(dims[1]);
  const h = Number(dims[2]);
  if (!(w > 0 && h > 0)) return "";
  const ratio = w / h;

  let best = "1:1";
  let bestDist = Infinity;
  for (const candidate of FLOW_ASPECT_RATIOS) {
    const [cw, ch] = candidate.split(":").map(Number);
    const dist = Math.abs(Math.log(ratio / (cw / ch)));
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

export function pickResolution(fields = {}) {
  const raw = String(fields.resolution ?? fields.image_size ?? "").trim();
  if (raw) return raw;
  const q = String(fields.quality ?? "").trim().toLowerCase();
  if (q === "standard" || q === "low") return "1k";
  if (q === "hd" || q === "high" || q === "medium") return "2k";
  if (/^(\d+k|highest|max)$/i.test(q)) return q;
  return "";
}

export function pickThinkingLevel(fields = {}, headers) {
  const raw = fields.thinking_level ?? fields.reasoning_effort ?? getHeader(headers, "x-magpie-effort");
  return String(raw ?? "").trim();
}

export function modelSlug(rawName) {
  return String(rawName ?? "")
    .replace(/[^\w.\s-]+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
}

export function modelQueryFromId(modelId, modelCatalog) {
  const clean = String(modelId ?? "").replace(/^[^/]+\//, "").trim();
  if (!clean || clean === "latest") return "latest";
  const fromCatalog = modelCatalog?.[clean]?.options?.flowModel;
  if (fromCatalog) return fromCatalog;
  return clean.replace(/-/g, " ");
}

function getHeader(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) ?? "";
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === want) return Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "");
  }
  return "";
}

async function readRawBody(fetchInput, init) {
  const body = init?.body;
  if (body !== undefined && body !== null) {
    if (typeof FormData !== "undefined" && body instanceof FormData) return body;
    if (typeof body === "string") return new TextEncoder().encode(body);
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    if (typeof Blob !== "undefined" && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
    return new Uint8Array(await new Response(body).arrayBuffer());
  }
  if (fetchInput && typeof fetchInput.arrayBuffer === "function") return new Uint8Array(await fetchInput.arrayBuffer());
  if (fetchInput && typeof fetchInput.text === "function") return new TextEncoder().encode(await fetchInput.text());
  return new Uint8Array();
}

function validateImageBytes(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (!buf.length) throw new ImageApiError(400, "reference image is empty", { noRetry: true });
  if (buf.length > MAX_REFERENCE_BYTES) throw new ImageApiError(400, "reference image exceeds the 32 MB limit", { noRetry: true });
  const mimeType = sniffImageMime(buf);
  if (!mimeType || mimeType === "application/zip") {
    throw new ImageApiError(400, "reference image must be PNG, JPEG, GIF, or WebP", { noRetry: true });
  }
  return { bytes: buf, mimeType, ext: EXT_BY_MIME[mimeType] || ".png" };
}

function decodeImageString(value) {
  const raw = String(value ?? "").trim();
  if (!raw) throw new ImageApiError(400, "reference image is empty", { noRetry: true });
  if (/^https?:\/\//i.test(raw)) {
    throw new ImageApiError(400, "reference image must be bytes or a data: URL, not an external URL", { noRetry: true });
  }
  let payload = raw;
  let isBase64 = true;
  if (/^data:/i.test(raw)) {
    const comma = raw.indexOf(",");
    if (comma < 0) throw new ImageApiError(400, "invalid data: URL in reference image", { noRetry: true });
    isBase64 = /;base64(?:;|$)/i.test(raw.slice(5, comma));
    payload = raw.slice(comma + 1);
  }
  const buf = isBase64 ? Buffer.from(payload.replace(/\s+/g, ""), "base64") : Buffer.from(decodeURIComponent(payload));
  return validateImageBytes(buf);
}

function decodeImageItem(item) {
  if (typeof item === "string") return decodeImageString(item);
  if (item && typeof item === "object") {
    const candidate = item.image_url?.url ?? item.image_url ?? item.url ?? item.b64_json ?? item.data;
    if (typeof candidate === "string") return decodeImageString(candidate);
  }
  throw new ImageApiError(400, "unsupported reference image entry", { noRetry: true });
}

export async function parseImageRequest(routeKind, fetchInput, init = {}) {
  const headers = init?.headers ?? fetchInput?.headers;
  const contentType = getHeader(headers, "content-type");
  const raw = await readRawBody(fetchInput, init);
  const isMultipart = (typeof FormData !== "undefined" && raw instanceof FormData) || /^multipart\/form-data\b/i.test(contentType.trim());

  let fields = {};
  const references = [];
  if (isMultipart) {
    let form;
    try {
      form = raw instanceof FormData ? raw : await new Response(raw, { headers: { "content-type": contentType } }).formData();
    } catch {
      throw new ImageApiError(400, "request body could not be parsed as multipart/form-data", { noRetry: true });
    }
    for (const [name, value] of form.entries()) {
      const key = String(name || "").trim();
      if (key === "mask" || key === "mask[]") {
        if (typeof value !== "string" || value.trim() !== "") {
          throw new ImageApiError(400, "Flow image editing does not support mask inpainting; omit mask and describe the edit in prompt", { noRetry: true });
        }
        continue;
      }
      if (/^(image|images|reference_images)(\[\])?$/.test(key)) {
        if (typeof value === "string") {
          if (value.trim()) references.push(decodeImageString(value));
        } else {
          references.push(validateImageBytes(Buffer.from(await value.arrayBuffer())));
        }
        continue;
      }
      if (typeof value === "string" && fields[key] === undefined) fields[key] = value;
    }
  } else {
    const text = Buffer.from(raw).toString("utf8").trim();
    if (!text) throw new ImageApiError(400, "request body is empty", { noRetry: true });
    try {
      fields = JSON.parse(text);
    } catch {
      throw new ImageApiError(400, "request body must be valid JSON or multipart/form-data", { noRetry: true });
    }
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      throw new ImageApiError(400, "request body must be a JSON object", { noRetry: true });
    }
    if (fields.mask != null && fields.mask !== "" && fields.mask !== false) {
      throw new ImageApiError(400, "Flow image editing does not support mask inpainting; omit mask and describe the edit in prompt", { noRetry: true });
    }
    for (const key of ["image", "images", "reference_images"]) {
      const val = fields[key];
      if (val == null || val === "") continue;
      for (const item of Array.isArray(val) ? val : [val]) references.push(decodeImageItem(item));
    }
  }

  const prompt = typeof fields.prompt === "string" ? fields.prompt.trim() : "";
  if (!prompt) throw new ImageApiError(400, "prompt is required", { noRetry: true });

  const n = fields.n === undefined || fields.n === null || fields.n === "" ? 1 : Number(fields.n);
  if (!Number.isInteger(n) || n < 1 || n > MAX_DRAWINGS) {
    throw new ImageApiError(400, `n must be an integer from 1 to ${MAX_DRAWINGS}`, { noRetry: true });
  }
  if (routeKind === "edits" && references.length === 0) {
    throw new ImageApiError(400, "at least one reference image is required for /images/edits", { noRetry: true });
  }
  if (references.length > MAX_REFERENCE_IMAGES) {
    throw new ImageApiError(400, `Flow supports at most ${MAX_REFERENCE_IMAGES} reference images (got ${references.length})`, { noRetry: true });
  }

  const responseFormat = typeof fields.response_format === "string" ? fields.response_format.trim().toLowerCase() : "b64_json";
  if (responseFormat && responseFormat !== "b64_json" && responseFormat !== "url") {
    throw new ImageApiError(400, 'response_format must be "b64_json" or "url"', { noRetry: true });
  }

  const dlQuality = String(fields.download_quality ?? "original").trim().toLowerCase();
  if (!["original", "upscaled", "4k", "8k"].includes(dlQuality)) {
    throw new ImageApiError(400, 'download_quality must be "original", "upscaled", "4k", or "8k"', { noRetry: true });
  }

  const maxCreditsRaw = fields.max_credits !== undefined ? Number(fields.max_credits) : undefined;
  return {
    prompt,
    model: typeof fields.model === "string" ? fields.model.trim() : "",
    n,
    aspectRatio: pickAspectRatio(fields),
    resolution: pickResolution(fields),
    thinkingLevel: pickThinkingLevel(fields, headers),
    downloadQuality: dlQuality,
    maxCredits: Number.isFinite(maxCreditsRaw) ? maxCreditsRaw : undefined,
    outputDir: typeof fields.output_dir === "string" && fields.output_dir.trim() ? fields.output_dir.trim() : undefined,
    references,
    responseFormat: responseFormat || "b64_json",
  };
}

function respondJsonError(status, message, opts = {}) {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (opts.signIn) headers.set("X-Magpie-Sign-In", opts.signIn);
  return new Response(JSON.stringify({ error: { message, type: status === 400 ? "invalid_request_error" : "api_error" } }), {
    status,
    headers,
  });
}

export async function handleImageFetch(routeKind, fetchInput, init = {}, deps = {}) {
  const method = String(init?.method ?? fetchInput?.method ?? "POST").toUpperCase();
  if (method !== "POST") return respondJsonError(405, "use POST for /images/generations and /images/edits");

  let parsed;
  try {
    parsed = await parseImageRequest(routeKind, fetchInput, init);
  } catch (err) {
    return respondJsonError(err?.statusCode ?? 400, err?.message || String(err));
  }

  try {
    const generate = deps.generate ?? generateFlowImages;
    const signal = init?.signal ?? fetchInput?.signal;
    const model = modelQueryFromId(parsed.model, deps.modelCatalog);
    const result = await generate(
      {
        ...parsed,
        model,
        maxCredits: parsed.maxCredits ?? deps.maxCredits ?? 20,
        projectUrl: deps.projectUrl,
        cdpPort: deps.cdpPort,
        profileDir: deps.profileDir,
      },
      signal,
    );

    const saveDir = parsed.outputDir || deps.saveDir;
    const savedFiles = [];
    if (saveDir) {
      const dir = resolve(saveDir);
      mkdirSync(dir, { recursive: true });
      const stem = `flow-${Date.now()}`;
      for (const [i, img] of result.images.entries()) {
        const ext = EXT_BY_MIME[img.mimeType] || ".jpeg";
        const filePath = join(dir, result.images.length > 1 ? `${stem}-v${i + 1}${ext}` : `${stem}${ext}`);
        writeFileSync(filePath, img.bytes);
        savedFiles.push(filePath);
      }
    }

    const data = result.images.map((img, i) => {
      const b64 = img.bytes.toString("base64");
      const entry =
        parsed.responseFormat === "url"
          ? { url: `data:${img.mimeType};base64,${b64}`, media_type: img.mimeType }
          : { b64_json: b64, media_type: img.mimeType };
      if (savedFiles[i]) entry.file_path = savedFiles[i];
      return entry;
    });

    return new Response(
      JSON.stringify({
        created: Math.floor(Date.now() / 1000),
        data,
        usage: { credits: result.credits ?? 0 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  } catch (err) {
    return respondJsonError(err?.statusCode ?? 502, err?.message || String(err), { signIn: err?.signIn });
  }
}
