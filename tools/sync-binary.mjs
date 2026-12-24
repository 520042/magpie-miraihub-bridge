/**
 * sync-binary.mjs —— 把上游 MiraiHub 的 release 二进制同步进插件 `bin/`
 *
 * 目的（2026-12-24 用户要求）：「github 上直接先运行更新，更新后自动提交，
 * 然后我这边插件就可以直接更新了」——由 `.github/workflows/sync-binary.yml`
 * 定时调用本脚本：上游发新版 → 下载校验 → 提交 `bin/miraihub.exe` →
 * Magpie 插件自动更新拉到新 commit → 本机下次拉起网关就是新版。
 *
 * 设计要点（沿用 wbbridge 同款做法，都是踩出来的）：
 *
 *   1. **只信 sha256，不信文件名**。判据是二进制的 sha256，不是资产名。
 *      上游资产名带版本号（`miraihub-1.7.0-windows-x64.exe`），按名字比
 *      永远"有差异"。
 *
 *   2. **先落临时文件再换手**。下载 → 校验 → 写 `.new` → rename，
 *      中途失败不会留下半个 exe 把插件搞崩。
 *
 *   3. **没有校验值就拒绝同步**。上游 release 同时提供资产 `digest`
 *      （`sha256:…`）和 `<资产名>.sha256` 旁路文件；两个都拿不到时不下载
 *      执行体（宁可不更，也不要一个来路不明的 exe）。
 *
 *   4. **默认只检查不下载**。`--check` 打状态就退（有新版 exit 20），
 *      真同步必须显式 `--sync`，避免在只读环境里跑出副作用。
 *
 *   5. **Node 的 fetch 不读代理变量**（undici 默认行为）。本机/CI 有代理时
 *      优先用 curl，fetch 兜底。
 *
 * 用法：
 *   node tools/sync-binary.mjs                        # 看有没有新版（只读）
 *   node tools/sync-binary.mjs --check                # 同上
 *   node tools/sync-binary.mjs --sync                 # 有新版就下载替换
 *   node tools/sync-binary.mjs --sync --force         # 无视版本重下
 *   node tools/sync-binary.mjs --sync --platform windows-amd64
 *   node tools/sync-binary.mjs --json                 # 输出 JSON（给 CI 用）
 *
 * 退出码：0 = 已是最新 / 同步成功；1 = 出错；20 = 有新版本但未同步（--check）
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_DIR = path.join(HERE, "..", "bin");
const MANIFEST = path.join(BIN_DIR, "manifest.json");

const OWNER = "xiaofan6ya";
const REPO = "MiraiHub";
/** 用列表而不是 latest：自己按 semver 挑，避免上游把 latest 标错或只发预发布。 */
const API = `https://api.github.com/repos/${OWNER}/${REPO}/releases?per_page=30`;
const UA = "magpie-miraihub-bridge-sync";

/**
 * 上游桌面产物后缀。MiraiHub 目前只发 Windows exe 与 Android apk
 * （实测 v1.7.0 资产：`miraihub-1.7.0-windows-x64.exe` / `-android-arm64.apk`
 * 各带一个 `.sha256`），Linux/macOS 没有桌面包 —— 所以这里刻意只列 windows，
 * 其它平台走到 `diskNameFor()` 会明确报错而不是悄悄放个错文件进仓库。
 */
const SUFFIX = {
  "windows-amd64": "windows-x64.exe",
};

/* ────────────────────────── 纯函数（可单测） ────────────────────────── */

export function detectPlatform(arg) {
  if (arg) return arg;
  const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  return `${os}-${arch}`;
}

/** 落到 `bin/` 的文件名。`managed.mjs::findLaunch` 找的就是 `miraihub.exe`。 */
export function diskNameFor(platform) {
  if (!SUFFIX[platform]) {
    throw new Error(
      `MiraiHub 上游没有 ${platform} 的桌面包（实测只发 windows-x64 exe / android apk）。` +
        ` 要在别的机器上同步 Windows 包请加 --platform windows-amd64`,
    );
  }
  return platform === "windows-amd64" ? "miraihub.exe" : `miraihub-${platform}.exe`;
}

/** 上游资产名：`miraihub-<version>-windows-x64.exe` */
export function assetNameFor(version, platform) {
  const suffix = SUFFIX[platform];
  if (!suffix) throw new Error(`不支持的平台 ${platform}`);
  return `miraihub-${verOf(version)}-${suffix}`;
}

/** 去 v 前缀：v1.7.0 → 1.7.0 */
export function verOf(tag) {
  return String(tag ?? "").trim().replace(/^v/i, "");
}

/**
 * 版本号比较：1.7.0 > 1.6.0 > 1.5.0-rc1。
 * 数字段按数值比，非数字段（rc/beta）按「数字段更新」处理——
 * 我们只在正式 release 里挑（prerelease 已过滤），这里够用且不会误判。
 */
export function cmpVer(a, b) {
  const pa = verOf(a).split(/[._-]/);
  const pb = verOf(b).split(/[._-]/);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d > 0 ? 1 : -1;
      continue;
    }
    if (nx !== ny) return nx ? 1 : -1;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/** 从 `.sha256` 旁路文件文本里取 64 位十六进制（格式 `hash  filename`）。 */
export function parseSha(text) {
  const m = String(text ?? "").match(/\b[0-9a-fA-F]{64}\b/);
  return m ? m[0].toLowerCase() : "";
}

/**
 * 从 release 列表里挑「该平台可用的最新版」。
 * 过滤 draft/prerelease；资产名必须**完全等于** `miraihub-<tag 版本>-windows-x64.exe`
 * （上游版本对不上资产名的包直接跳过，避免拿到旧包当新版）。
 */
export function pickLatest(releases, platform = "windows-amd64") {
  const rows = Array.isArray(releases) ? releases : [];
  let best = null;
  for (const r of rows) {
    if (!r || r.draft || r.prerelease) continue;
    const version = verOf(r.tag_name);
    if (!version) continue;
    let want;
    try {
      want = assetNameFor(version, platform);
    } catch {
      throw new Error(`不支持的平台 ${platform}`);
    }
    const assets = Array.isArray(r.assets) ? r.assets : [];
    const asset = assets.find((a) => a && a.name === want);
    if (!asset) continue;
    const cand = {
      tag: r.tag_name,
      version,
      asset,
      checksum: assets.find((a) => a && a.name === want + ".sha256") || null,
      sha256: String(asset.digest || "").replace(/^sha256:/i, "").toLowerCase(),
      publishedAt: r.published_at || "",
      url: r.html_url || "",
    };
    if (!best || cmpVer(cand.version, best.version) > 0) best = cand;
  }
  return best;
}

/** Windows PE 头 + 体积下限：防「下到一个 HTML 错误页也当 exe 提交」。 */
export function looksLikeExe(buf, minBytes = 1 << 20) {
  return Buffer.isBuffer(buf) && buf.length >= minBytes && buf[0] === 0x4d && buf[1] === 0x5a;
}

/* ────────────────────────── manifest ────────────────────────── */

function readManifest() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  } catch {
    return null;
  }
}

function writeManifest(obj) {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmp = `${MANIFEST}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, MANIFEST);
}

function sha256File(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

/* ────────────────────────── 网络 ────────────────────────── */

function proxyEnv() {
  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ""
  );
}

async function ghJSON(url) {
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": UA,
    ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
  };
  // 先 fetch；失败（含 403/429 限流、代理不通）再 curl —— 走代理时 curl 常是另一条出口 IP
  let fetchErr = "";
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
    if (res.ok) return res.json();
    fetchErr = res.status === 403 || res.status === 429
      ? `HTTP ${res.status}（GitHub API 限流；设 GITHUB_TOKEN 可提到 5000 次/小时）`
      : `HTTP ${res.status}`;
  } catch (e) {
    fetchErr = e?.cause?.code || e?.message || String(e);
  }

  const tmp = path.join(BIN_DIR, `.ghjson.${process.pid}.tmp`);
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const ok = await curlToFile(url, tmp, proxyEnv());
  if (!ok) {
    try { fs.unlinkSync(tmp); } catch {}
    throw new Error(`查询 release 失败：fetch ${fetchErr}；curl 也不通`);
  }
  try {
    const text = fs.readFileSync(tmp, "utf8");
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`查询 release 失败：fetch ${fetchErr}；curl 拿到的不是合法 JSON（${e?.message ?? e}）`);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function curlToFile(url, dest, proxy) {
  return new Promise((resolve) => {
    const args = ["-sSL", "--fail", "--retry", "3", "--retry-delay", "2", "--max-time", "900"];
    if (proxy) args.push("--proxy", proxy);
    args.push("-o", dest, url);
    const child = spawn("curl", args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    child.on("error", () => resolve(false)); // 没装 curl
    child.on("close", (code) => {
      resolve(code === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 0);
    });
  });
}

/**
 * 下载并（可选）校验。有代理先 curl，无代理先 fetch。
 * sha256 不符是硬失败：删掉临时文件直接抛，不换通道重试。
 */
async function download(url, expectSha, { proxy = "" } = {}) {
  const tmp = path.join(BIN_DIR, `.download.${process.pid}.${Date.now()}.part`);
  const ordered = proxyEnv() || proxy ? ["curl", "fetch"] : ["fetch", "curl"];
  let lastErr = "";
  fs.mkdirSync(BIN_DIR, { recursive: true });

  for (const how of ordered) {
    try {
      if (how === "curl") {
        if (!(await curlToFile(url, tmp, proxy || proxyEnv()))) {
          lastErr = "curl 下载失败（没装 curl / 代理不通 / 资产 404）";
          continue;
        }
      } else {
        const res = await fetch(url, {
          headers: { "user-agent": UA, accept: "application/octet-stream" },
          signal: AbortSignal.timeout(600_000),
        });
        if (!res.ok) {
          lastErr = `fetch HTTP ${res.status}`;
          continue;
        }
        fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
      }

      const buf = fs.readFileSync(tmp);
      if (!buf.length) {
        lastErr = `${how} 下到 0 字节`;
        continue;
      }
      if (expectSha) {
        const got = crypto.createHash("sha256").update(buf).digest("hex");
        try { fs.unlinkSync(tmp); } catch {}
        if (got !== expectSha) {
          throw new Error(
            `sha256 不符！\n  期望 ${expectSha}\n  实际 ${got}\n  （链路损坏或被替换，已丢弃，不会提交进仓库）`,
          );
        }
      } else {
        try { fs.unlinkSync(tmp); } catch {}
      }
      return buf;
    } catch (e) {
      if (String(e?.message || "").includes("sha256 不符")) throw e;
      lastErr = e?.cause?.code || e?.message || String(e);
    }
  }

  try { fs.unlinkSync(tmp); } catch {}
  throw new Error(
    `下载失败：${lastErr}\n  已试过：${ordered.join(" → ")}\n` +
      (proxyEnv() ? `  检测到代理 ${proxyEnv()}（Node fetch 不读代理变量，已优先用 curl）` : "  本机需要代理的话请设 HTTPS_PROXY 再跑"),
  );
}

/* ────────────────────────── 主流程 ────────────────────────── */

export async function syncBinary({
  mode = "check",
  platform = "",
  force = false,
  json = false,
  proxy = "",
  log = console,
} = {}) {
  const plat = detectPlatform(platform);
  const diskName = diskNameFor(plat); // 不支持的平台在这里就抛
  const out = (...a) => {
    if (!json) log.log(...a);
  };

  const releases = await ghJSON(API);
  const best = pickLatest(releases, plat);
  if (!best) {
    throw new Error(
      `在 ${OWNER}/${REPO} 最近的 release 里没找到 ${plat} 的可校验桌面包。\n` +
        `（期望资产名：${(() => { try { return assetNameFor("<版本>", plat); } catch { return "?"; } })()}）`,
    );
  }

  const dest = path.join(BIN_DIR, diskName);
  const manifest = readManifest();
  const localSha = fs.existsSync(dest) ? sha256File(dest) : "";
  const prev = manifest?.[plat];

  out(`上游最新：${best.tag}（${String(best.publishedAt).slice(0, 10)}）`);
  out(`目标平台：${plat} → ${diskName}`);
  out(`资产：${best.asset.name}（${(Number(best.asset.size || 0) / 1048576).toFixed(1)}MB）`);
  out(`本地现状：${localSha ? localSha.slice(0, 16) + "…" : "（bin/ 里还没有）"}`);
  if (prev) out(`上次同步：${prev.version}  ${String(prev.sha256).slice(0, 16)}…`);

  const same = prev?.version === best.version && !!localSha && localSha === prev.sha256;
  if (same && !force) {
    out(`\n✓ 已是最新（${best.version}），无需同步。`);
    const r = { status: "up-to-date", version: best.version, sha256: localSha, platform: plat };
    if (json) log.log(JSON.stringify(r));
    return r;
  }

  out(`\n↑ 需要同步：${prev?.version ?? "（未同步过）"} → ${best.version}`);
  if (mode !== "sync") {
    out(`\n（只检查，未下载。真同步请加 --sync）`);
    const r = { status: "outdated", version: best.version, platform: plat, asset: best.asset.name };
    if (json) log.log(JSON.stringify(r));
    return r;
  }

  // 校验值来源：① API 的 asset.digest ② 上游 .sha256 旁路文件。都没有 → 拒绝。
  let expect = best.sha256;
  let shaFrom = "digest";
  if (!expect && best.checksum?.browser_download_url) {
    const side = await download(best.checksum.browser_download_url, "", { proxy });
    expect = parseSha(side.toString("utf8"));
    shaFrom = "sidecar";
  }
  if (!/^[0-9a-f]{64}$/.test(expect)) {
    throw new Error("拿不到可信的 sha256（上游既没有 asset.digest 也没有 .sha256 旁路文件），拒绝同步未校验的执行体");
  }

  out(`\n↓ 下载 ${best.asset.name}（校验来源：${shaFrom}）…`);
  const buf = await download(best.asset.browser_download_url, expect, { proxy });
  if (!looksLikeExe(buf)) {
    throw new Error(`下到的东西不像 Windows EXE（${buf.length} 字节，头两字节 ${buf.subarray(0, 2).toString("hex")}），已中止`);
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmpBin = `${dest}.new`;
  fs.writeFileSync(tmpBin, buf, { mode: 0o755 });
  fs.renameSync(tmpBin, dest);

  const next = {
    ...(manifest || {}),
    [plat]: {
      version: best.version,
      tag: best.tag,
      sha256: expect,
      file: diskName,
      asset: best.asset.name,
      assetSha256: expect,
      syncedAt: new Date().toISOString(),
      source: best.url || `https://github.com/${OWNER}/${REPO}/releases/tag/${best.tag}`,
    },
  };
  writeManifest(next);

  out(`\n✓ 已同步 → ${dest}`);
  out(`  sha256 ${expect}`);
  out(`  manifest ${path.relative(process.cwd(), MANIFEST) || MANIFEST}`);
  out(`\n插件的 findLaunch 在 binaryPath 为空时会直接用 bin/${diskName}。`);

  const r = { status: "synced", version: best.version, sha256: expect, platform: plat, file: diskName };
  if (json) log.log(JSON.stringify(r));
  return r;
}

/* ────────────────────────── CLI ────────────────────────── */

async function main() {
  const argv = process.argv.slice(2);
  const has = (f) => argv.includes(f);
  const val = (f) => {
    const i = argv.indexOf(f);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const json = has("--json");
  const mode = has("--sync") ? "sync" : "check";

  try {
    const r = await syncBinary({
      mode,
      platform: val("--platform") || "",
      force: has("--force"),
      json,
      proxy: val("--proxy") || "",
    });
    if (r.status === "outdated") process.exitCode = 20;
  } catch (e) {
    if (json) console.log(JSON.stringify({ status: "error", error: e?.message ?? String(e) }));
    else console.error(`\n✗ ${e?.message ?? e}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
