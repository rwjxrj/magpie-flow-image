import {
  closeAllManagedBrowsers,
  closeManagedBrowser,
  DEFAULT_CDP_PORT,
  DEFAULT_PROFILE_DIR,
  DEFAULT_PROJECT_URL,
  getFlowPage,
  inEnglish,
  isCdpUp,
  killManagedBrowsersSync,
} from "./chrome.js";
import { discoverImageOptions, ensureInProject, getFlowState, readFlowCache, withBrowserLock, writeFlowCache } from "./flow.js";
import { handleImageFetch, imageRoute, modelSlug } from "./image-api.js";

const PROVIDER = "flow-image";
const IMAGE_NPM = "@ai-sdk/openai-compatible";
const BASE_URL = "flow://local";

const DEFAULT_MODEL_DEFS = {
  "nano-banana-3": { name: "Nano Banana 3", raw: "🍌 Nano Banana 3" },
  "nano-banana-2.1": { name: "Nano Banana 2.1", raw: "🍌 Nano Banana 2.1" },
  "nano-banana-2-lite": { name: "Nano Banana 2 Lite", raw: "🍌 Nano Banana 2 Lite" },
};

function defaultConfigModels() {
  return Object.fromEntries(
    Object.entries(DEFAULT_MODEL_DEFS).map(([id, def]) => [
      id,
      {
        name: def.name,
        reasoning: false,
        tool_call: false,
        attachment: true,
        modalities: { input: ["text", "image"], output: ["image"] },
        limit: { context: 0, output: 0 },
        cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        variants: { low: {}, medium: {}, high: {} },
        options: { flowModel: def.raw },
        provider: { npm: IMAGE_NPM },
      },
    ]),
  );
}

function buildCatalogModel(slug, displayName, rawLabel, liveOpts) {
  const variants = liveOpts?.thinking_levels?.length
    ? Object.fromEntries(liveOpts.thinking_levels.map((l) => [l.toLowerCase(), {}]))
    : { low: {}, medium: {}, high: {} };
  const tag = liveOpts?.resolutions?.length ? liveOpts.resolutions.join("/").slice(0, 16) : "Flow 2K";
  return {
    id: slug,
    providerID: PROVIDER,
    name: displayName,
    npm: IMAGE_NPM,
    api: { id: slug, url: BASE_URL, npm: IMAGE_NPM },
    status: "active",
    headers: {},
    options: { flowModel: rawLabel },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 0, output: 0 },
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: true,
      toolcall: false,
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: false, image: true, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    tag,
    release_date: "",
    variants,
  };
}

function connFromAuth(auth, options) {
  const meta = auth?.metadata ?? {};
  const projectUrl =
    (typeof auth?.key === "string" && /^https:\/\/flow\.google\.com\//.test(auth.key) ? auth.key : undefined) ||
    meta.projectUrl ||
    options?.projectUrl ||
    DEFAULT_PROJECT_URL;
  const cdpPort = Number(meta.cdpPort ?? options?.cdpPort ?? DEFAULT_CDP_PORT);
  const profileDir = meta.profileDir || options?.profileDir || DEFAULT_PROFILE_DIR;
  return { projectUrl, cdpPort, profileDir };
}

function fellBack(baseModels, reason) {
  const copy = { ...baseModels };
  copy[Symbol.for("magpie.fellBack")] = true;
  if (reason) copy[Symbol.for("magpie.fellBackWhy")] = reason;
  return copy;
}

export async function FlowImagePlugin(input, options) {
  let latestCatalog = {};
  const onExit = () => {
    void closeAllManagedBrowsers();
    killManagedBrowsersSync();
  };
  process.once("SIGINT", onExit);
  process.once("SIGTERM", onExit);
  process.once("beforeExit", onExit);

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "Google Flow Image",
        npm: IMAGE_NPM,
        api: BASE_URL,
        models: defaultConfigModels(),
      };
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "oauth",
          label: "Sign in with Google Flow (Chrome)",
          prompts: [
            {
              type: "text",
              key: "projectUrl",
              message: "Google Flow project URL (leave blank for default)",
              placeholder: DEFAULT_PROJECT_URL,
            },
            {
              type: "text",
              key: "cdpPort",
              message: "Chrome CDP port (leave blank for 9334)",
              placeholder: String(DEFAULT_CDP_PORT),
            },
          ],
          async authorize(inputs = {}, ctx = {}) {
            const projectUrl = inputs?.projectUrl?.trim() || options?.projectUrl || DEFAULT_PROJECT_URL;
            const cdpPort = Number(inputs?.cdpPort?.trim() || options?.cdpPort || DEFAULT_CDP_PORT);
            const profileDir = options?.profileDir || DEFAULT_PROFILE_DIR;

            const page = await getFlowPage({ projectUrl, cdpPort, profileDir, headless: false });
            await page.bringToFront().catch(() => {});

            return {
              url: inEnglish(projectUrl),
              opened: true,
              instructions: "Complete Google sign-in in the opened Flow Chrome window (if not already signed in).",
              method: "auto",
              async callback(_, cbCtx = {}) {
                const signal = cbCtx.signal ?? ctx.signal;
                const deadline = Date.now() + 5 * 60_000;
                while (Date.now() < deadline) {
                  if (signal?.aborted) return { type: "failed", error: "Sign-in cancelled." };
                  const st = await getFlowState({ detailed: false, projectUrl, cdpPort, profileDir, headless: false }).catch(() => null);
                  if (st?.signedIn && st?.inProject) {
                    const detailed = await withBrowserLock(cdpPort, () =>
                      getFlowState({ detailed: true, projectUrl, cdpPort, profileDir, headless: false }),
                    ).catch(() => st);
                    const accountId = detailed.plan ? `flow-${cdpPort} (${detailed.plan})` : `flow-${cdpPort}`;
                    await closeManagedBrowser(cdpPort).catch(() => {});
                    return {
                      type: "success",
                      refresh: "cdp",
                      access: projectUrl,
                      expires: 0,
                      accountId,
                      metadata: { projectUrl, cdpPort, profileDir },
                    };
                  }
                  await new Promise((r) => setTimeout(r, 1000));
                }
                return { type: "failed", error: "Timed out waiting for Google Flow sign-in in Chrome." };
              },
            };
          },
        },
        {
          type: "api",
          label: "Flow Project URL & CDP Port",
          placeholder: DEFAULT_PROJECT_URL,
          prompts: [
            {
              type: "text",
              key: "cdpPort",
              message: "Chrome CDP port (default: 9334)",
              placeholder: String(DEFAULT_CDP_PORT),
            },
          ],
          async authorize(inputs = {}) {
            const projectUrl = (inputs?.key || inputs?.apiKey || "").trim() || DEFAULT_PROJECT_URL;
            if (!/^https:\/\/(flow\.google\.com|labs\.google\/fx)\//i.test(projectUrl)) {
              return { type: "failed", error: "Project URL must start with https://flow.google.com/" };
            }
            const cdpPort = Number(inputs?.cdpPort?.trim() || options?.cdpPort || DEFAULT_CDP_PORT);
            return {
              type: "success",
              key: projectUrl,
              accountId: `flow-${cdpPort}`,
              metadata: { projectUrl, cdpPort, profileDir: options?.profileDir || DEFAULT_PROFILE_DIR },
            };
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        const conn = connFromAuth(auth, options);
        return {
          baseURL: BASE_URL,
          async fetch(fetchInput, init) {
            const url = typeof fetchInput === "string" ? fetchInput : fetchInput?.url;
            const kind = imageRoute(url);
            if (!kind) {
              return new Response(
                JSON.stringify({
                  error: {
                    message: "flow-image models only support /v1/images/generations and /v1/images/edits",
                    type: "invalid_request_error",
                  },
                }),
                { status: 400, headers: { "Content-Type": "application/json" } },
              );
            }
            return handleImageFetch(kind, fetchInput, init, {
              ...conn,
              modelCatalog: latestCatalog,
              maxCredits: options?.maxCredits ?? 20,
              saveDir: options?.saveDir ?? options?.outputDir,
            });
          },
        };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) return { error: "Not signed in.", windows: [] };
        const conn = connFromAuth(auth, options);
        if (!(await isCdpUp(conn.cdpPort))) {
          const cached = readFlowCache(conn.projectUrl)?.usage;
          if (cached?.credits_remaining != null) {
            return {
              plan: cached.plan || "Google Flow",
              user: auth.accountId || `flow-${conn.cdpPort}`,
              windows: [
                {
                  name: "Credits",
                  balance: cached.credits_remaining,
                  balanceText: `${cached.credits_remaining.toLocaleString()} credits (休眠缓存)`,
                  unit: "credits",
                },
              ],
            };
          }
          return { error: "休眠中（首次生图或登录后自动更新额度）", windows: [] };
        }
        try {
          const st = await withBrowserLock(conn.cdpPort, () => getFlowState({ detailed: true, ...conn }));
          if (!st.signedIn) return { signIn: "expired", error: st.hint, windows: [] };
          if (!st.inProject) return { error: st.hint, windows: [] };
          return {
            plan: st.plan || "Google Flow",
            user: auth.accountId || `flow-${conn.cdpPort}`,
            windows:
              st.credits_remaining != null
                ? [
                    {
                      name: "Credits",
                      balance: st.credits_remaining,
                      balanceText: `${st.credits_remaining.toLocaleString()} credits`,
                      unit: "credits",
                    },
                  ]
                : [],
          };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err), windows: [] };
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const base = Object.fromEntries(
          Object.entries(provider?.models ?? defaultConfigModels()).map(([id, m]) => [
            id,
            buildCatalogModel(id, m.name ?? id, m.options?.flowModel ?? m.name ?? id, undefined),
          ]),
        );
        if (!auth) return base;

        const conn = connFromAuth(auth, options);
        if (!(await isCdpUp(conn.cdpPort))) {
          const cached = readFlowCache(conn.projectUrl)?.options;
          if (!cached?.models?.length) return base;
          const out = {};
          for (const raw of cached.models) {
            const displayName = raw.replace(/^[^\wA-Za-z0-9]+/, "").trim() || raw;
            const slug = modelSlug(displayName);
            if (slug) out[slug] = buildCatalogModel(slug, displayName, raw, cached);
          }
          if (Object.keys(out).length) {
            latestCatalog = out;
            return out;
          }
          return base;
        }
        try {
          const live = await withBrowserLock(conn.cdpPort, async () => {
            const page = await getFlowPage(conn);
            if (/\/about|accounts\.google\.com/.test(page.url())) {
              throw Object.assign(new Error("Google Flow session expired. Sign in again."), { signIn: "expired" });
            }
            await ensureInProject(page);
            if (!/\/project\//.test(page.url())) return null;
            return discoverImageOptions(page);
          });
          if (!live?.models?.length) return fellBack(base, "Could not read live models from Flow project page.");
          writeFlowCache(conn.projectUrl, { options: live });

          const out = {};
          for (const raw of live.models) {
            const displayName = raw.replace(/^[^\wA-Za-z0-9]+/, "").trim() || raw;
            const slug = modelSlug(displayName);
            if (!slug) continue;
            out[slug] = buildCatalogModel(slug, displayName, raw, live);
          }
          if (!Object.keys(out).length) return fellBack(base, "Flow returned an empty model menu.");
          latestCatalog = out;
          return out;
        } catch (err) {
          if (err?.signIn === "expired") throw err;
          return fellBack(base, err instanceof Error ? err.message : String(err));
        }
      },
    },
  };
}

export default { id: PROVIDER, server: FlowImagePlugin };

export const _internal = {
  PROVIDER,
  BASE_URL,
  defaultConfigModels,
  buildCatalogModel,
  connFromAuth,
};
