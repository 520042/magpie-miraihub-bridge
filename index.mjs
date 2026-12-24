// magpie-miraihub-bridge — 把本机 MiraiHub 桥接为 Magpie 供应商。
//
// 设计同 workbuddy2api 桥接：**插件不懂上游协议**，只按 HTTP 接口消费。
//   · models  : GET  {base}/v1/models
//   · chat    : POST {base}/v1/chat/completions （原样透传，含 SSE）
//   · usage   : GET  {base}/v1/balance         （总积分 / Key 配额 / 账号数）
//   · 托管    : 找 MiraiHub 可执行文件或 repoPath+python，spawn 后等 /api/app/ready
//
// provider id 用 `miraihub`；与 workbuddy2api 桥接的 `wbbridge` 互不冲突。
import { getManagedRuntime, probe } from "./managed.mjs";

const PROVIDER = "miraihub";
const DEFAULT_BASE = "http://127.0.0.1:8790";

const ICON =
  "data:image/svg+xml;charset=utf-8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">' +
      '<rect width="64" height="64" rx="14" fill="#111827"/>' +
      '<path d="M14 42l10-16 9 11 6-8 11 13" fill="none" stroke="#34d399" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<circle cx="14" cy="42" r="3.2" fill="#fbbf24"/><circle cx="50" cy="42" r="3.2" fill="#fbbf24"/>' +
      "</svg>",
  );

function str(v) {
  return typeof v === "string" ? v.trim() : "";
}
function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function trimBase(v) {
  return str(v).replace(/\/+$/, "");
}

function opts(options) {
  const o = options ?? {};
  return {
    baseURL: trimBase(o.baseURL) || DEFAULT_BASE,
    apiKey: str(o.apiKey),
    refreshSec: Math.max(30, num(o.creditRefreshSec, 300)),
    dataDir: str(o.dataDir),
    binaryPath: str(o.binaryPath),
    repoPath: str(o.repoPath),
    pythonPath: str(o.pythonPath),
    args: str(o.args),
    autoStart: o.autoStart !== false,
    port: num(o.port, 0) || 8790,
    // 源码模式：off=按老路（bin/、binaryPath、repoPath）；auto=插件自己 clone/pip/构建/启动
    sourceMode: str(o.sourceMode) || "off",
    sourceRef: str(o.sourceRef) || "main",
    sourceRepo: str(o.sourceRepo),
    pipIndex: str(o.pipIndex),
    buildUi: str(o.buildUi) || "auto",
    host: str(o.host) || "127.0.0.1",
    // 管理后台公网地址（完整 URL，如 https://hub.example.com/admin）；空 = 用网关本机地址。
    adminUrl: str(o.adminUrl).replace(/\/+$/, ""),
  };
}

/** 解析登录时填的 "<base> <key>" / "<key>"；只填 key 用默认地址。 */
export function parseEndpoint(defaultBase, raw) {
  const s = str(raw);
  if (!s) return { base: defaultBase, key: "", manual: false };
  const parts = s.split(/[\s|]+/).filter(Boolean);
  if (parts.length >= 2) {
    const base = /^https?:\/\//i.test(parts[0]) ? parts[0] : `http://${parts[0]}`;
    return { base: trimBase(base), key: parts.slice(1).join(" "), manual: true };
  }
  const only = parts[0] || "";
  if (/^https?:\/\//i.test(only)) return { base: trimBase(only), key: "", manual: true };
  return { base: defaultBase, key: only, manual: false };
}

function fmt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "—";
  return v.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

async function apiGET(base, key, path, ms = 8000) {
  const headers = { accept: "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${trimBase(base)}${path}`, { method: "GET", headers, signal: AbortSignal.timeout(ms) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON（HTML 502 等） */ }
  return { ok: res.ok, status: res.status, json, text };
}

/** MiraiHub /v1/models 的一行 → Magpie 模型配置。 */
function toMagpieModel(row, base) {
  if (!row || typeof row.id !== "string" || !row.id.trim()) return null;
  const id = row.id.trim().replace(/\//g, "-");
  const ctx = num(row.context_window ?? row.context_length ?? row.context, 32768);
  const out = num(row.max_tokens ?? row.max_output_tokens, 4096);
  const efforts = Array.isArray(row.reasoning_efforts) ? row.reasoning_efforts
    : Array.isArray(row.reasoning?.efforts) ? row.reasoning.efforts : [];
  const variants = {};
  for (const e of efforts) {
    const k = typeof e === "string" ? e : e?.id;
    if (typeof k === "string" && k.trim()) variants[k] = { reasoningEffort: k };
  }
  return {
    id,
    providerID: PROVIDER,
    name: typeof row.name === "string" && row.name.trim() ? row.name : id,
    api: { id, url: base, npm: "@ai-sdk/openai-compatible" },
    limit: { context: Math.max(1024, ctx), output: Math.max(256, out) },
    capabilities: {
      temperature: true,
      reasoning: typeof row.reasoning === "boolean" ? row.reasoning : efforts.length > 0,
      toolcall: typeof row.tool_call === "boolean" ? row.tool_call : true,
      attachment: false,
      input: { text: true, image: row.vision === true, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    options: {},
    headers: {},
    variants,
    status: "active",
    release_date: "",
  };
}

/** /v1/balance → Magpie 窗口。 */
export function windowsFromBalance(json) {
  const b = json && typeof json === "object" ? json : {};
  const avail = num(b.balance ?? b.balance_remain);
  const upstream = num(b.upstream_balance_remain, avail);
  const q = b.key_quota && typeof b.key_quota === "object" ? b.key_quota : {};
  const limit = q.unlimited ? 0 : num(q.limit);
  const windows = [];

  windows.push({
    name: "可用积分",
    amount: avail,
    ...(limit > 0 ? { limit } : {}),
    unit: "credits",
    group: true,
  });

  if (upstream !== avail) {
    windows.push({
      name: "上游余额",
      balance: upstream,
      unit: "credits",
      aside: true,
      display: `${fmt(upstream)} 可用`,
      balanceText: `${fmt(upstream)} 可用`,
    });
  }

  const accounts = num(b.account_count, 0);
  if (accounts > 0) {
    windows.push({
      name: "绑定账号",
      balance: accounts,
      unit: "accounts",
      aside: true,
      display: `${fmt(accounts)} 个账号`,
      balanceText: `${fmt(accounts)} 个账号`,
    });
  }

  return windows;
}

export default async function miraiHubBridge(input, options = {}) {
  const cfg = opts(options);

  /** 管理后台地址：插件选项 adminUrl（公网反代 URL）优先，否则网关本机 /admin。 */
  const adminUrlOf = () => {
    if (cfg.adminUrl) return /\/$/.test(cfg.adminUrl) ? cfg.adminUrl : `${cfg.adminUrl}/`;
    return `${cfg.baseURL}/admin`;
  };
  const runtime = getManagedRuntime(input, {
    dataDir: cfg.dataDir,
    binaryPath: cfg.binaryPath,
    repoPath: cfg.repoPath,
    pythonPath: cfg.pythonPath,
    args: cfg.args,
    port: cfg.port,
    baseURL: cfg.baseURL,
    autoStart: cfg.autoStart,
    sourceMode: cfg.sourceMode,
    sourceRef: cfg.sourceRef,
    sourceRepo: cfg.sourceRepo,
    pipIndex: cfg.pipIndex,
    buildUi: cfg.buildUi,
    host: cfg.host,
  });

  // 侧栏页可能在任何钩子之前被点开：插件加载时先异步拉起网关（不 await，失败留给钩子报）。
  if (cfg.autoStart) runtime.ensure().catch(() => {});

  let lastKnown = { base: cfg.baseURL, key: cfg.apiKey };

  function endpointFor(auth) {
    const ep = parseEndpoint(cfg.baseURL, auth?.key);
    if (ep.manual) {
      lastKnown = { base: ep.base, key: ep.key };
      return { ...ep, manual: true };
    }
    return { base: lastKnown.base || cfg.baseURL, key: ep.key || lastKnown.key || cfg.apiKey, manual: false };
  }

  /** 确保网关可达：手动地址只探活；托管模式按需拉起。 */
  async function ensureGateway(auth) {
    const ep = endpointFor(auth);
    if (ep.manual || !cfg.autoStart) {
      const alive = await probe(ep.base);
      return alive.online ? { ok: true, base: ep.base, key: ep.key, attached: true }
        : { ok: false, base: ep.base, key: ep.key, reason: alive.reason };
    }
    try {
      const st = await runtime.ensure();
      const base = st.base || ep.base;
      lastKnown.base = base;
      return { ok: true, base, key: ep.key || lastKnown.key || cfg.apiKey, attached: st.attached, pid: st.pid };
    } catch (e) {
      return { ok: false, base: ep.base, key: ep.key, reason: e?.message ?? String(e) };
    }
  }

  let modelCache = null;
  const MODEL_TTL = 120_000;

  async function fetchModels(base, key) {
    if (modelCache && modelCache.base === base && Date.now() - modelCache.at < MODEL_TTL) return modelCache.models;
    const r = await apiGET(base, key, "/v1/models");
    if (!r.ok || !Array.isArray(r.json?.data)) {
      throw new Error(
        r.status === 401 || r.status === 403
          ? `MiraiHub 鉴权失败（HTTP ${r.status}）—— 请核对 API Key`
          : `拿不到模型目录（HTTP ${r.status}）`,
      );
    }
    const models = {};
    for (const row of r.json.data) {
      const m = toMagpieModel(row, `${trimBase(base)}/v1`);
      if (m) models[m.id] = m;
    }
    modelCache = { at: Date.now(), base, models };
    return models;
  }

  return {
    lifecycle: { dispose: () => runtime.stop() },

    async config(c) {
      c.provider ??= {};
      c.provider[PROVIDER] ??= {
        name: "MiraiHub（本机网关）",
        npm: "@ai-sdk/openai-compatible",
        api: `${cfg.baseURL}/v1`,
        models: {},
      };
      if (!str(c.provider[PROVIDER].api)) c.provider[PROVIDER].api = `${cfg.baseURL}/v1`;
      c.provider[PROVIDER].keysUrl = adminUrlOf();
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 3,
      icon: ICON,
      keysUrl: adminUrlOf(),
      methods: [
        {
          type: "api",
          label: "填写网关地址与 API Key（自动拉起 MiraiHub）",
          labels: { en: "Gateway address and API key (starts MiraiHub)" },
          placeholder: "http://127.0.0.1:8790  sk-xxxx",
          prompts: [
            {
              type: "password",
              key: "endpoint",
              message: "网关地址 与 API Key（空格分隔；只填 Key 用默认 127.0.0.1:8790）",
            },
          ],
          async authorize(inputs) {
            const ep = parseEndpoint(cfg.baseURL, inputs?.endpoint);
            if (!ep.key) return { type: "failed", error: "没填 API Key" };
            // 先把网关拉起来（托管）；失败也继续探一下，可能用户自己已经起了
            let base = ep.base;
            if (!ep.manual && cfg.autoStart) {
              try {
                const st = await runtime.ensure();
                base = st.base || base;
              } catch { /* 交给 probe 给出具体原因 */ }
            }
            const r = await apiGET(base, ep.key, "/v1/models");
            if (!r.ok) {
              return {
                type: "failed",
                error: `连不上 ${base} 或 Key 无效（HTTP ${r.status}）。\n请确认 MiraiHub 已启动，或改用「地址 Key」指定地址。`,
              };
            }
            lastKnown = { base, key: ep.key };
            return { type: "success", key: `${base} ${ep.key}` };
          },
        },
      ],

      async usage(auth) {
        try {
          const gw = await ensureGateway(auth);
          if (!gw.ok) return { error: gw.reason, signIn: "kept" };
          const r = await apiGET(gw.base, gw.key, "/v1/balance");
          if (!r.ok || !r.json) {
            return { error: r.status === 401 || r.status === 403 ? "API Key 无效或已停用" : `读取余额失败（HTTP ${r.status}）`, signIn: "kept" };
          }
          return { windows: windowsFromBalance(r.json), signIn: "kept" };
        } catch (e) {
          return { error: e?.message ?? String(e), signIn: "kept" };
        }
      },
    },

    async loader(getAuth) {
      const auth = (await getAuth()) ?? {};
      const gw = await ensureGateway(auth);
      const base = trimBase(gw.base);
      const key = gw.key || "";
      return {
        baseURL: `${base}/v1`,
        apiKey: key,
        async fetch(fetchInput, init) {
          if (!key) {
            return new Response(JSON.stringify({ error: { message: "MiraiHub 未登录：缺少 API Key", type: "auth_error" } }), {
              status: 401,
              headers: { "content-type": "application/json; charset=utf-8" },
            });
          }
          const headers = new Headers(init?.headers || (fetchInput instanceof Request ? fetchInput.headers : undefined));
          headers.set("authorization", `Bearer ${key}`);
          headers.delete("host");
          if (fetchInput instanceof Request) {
            return fetch(new Request(fetchInput, { headers }));
          }
          return fetch(String(fetchInput), { ...init, headers });
        },
      };
    },

    provider: {
      id: PROVIDER,
      async models(provider, ctx) {
        try {
          const auth = ctx?.auth ?? {};
          const gw = await ensureGateway(auth);
          if (!gw.ok) return provider.models ?? {};
          const models = await fetchModels(gw.base, gw.key);
          return Object.keys(models).length ? models : provider.models ?? {};
        } catch {
          return provider.models ?? {};
        }
      },
    },
  };
}
