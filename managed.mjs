// managed.mjs — 把本机 MiraiHub 当「托管子进程」来用（找二进制 → spawn → 等就绪 → 收进程）。
//
// MiraiHub 是 Python 服务（可 PyInstaller 打包成 exe）。它没有统一的 JS 入口，
// 所以这里只做两件事：
//   1. 按「binaryPath → 插件 bin/ → PATH → repoPath + python」的顺序找启动方式；
//   2. spawn 之后轮询 GET /api/app/ready 判就绪（不看端口上是否 2xx，防止误认别的服务）。
//
// 所有权约定：
//   · 原来就在跑的（用户自己起的 / Docker / 桌面端）→ attach，只连不管，退出时不动它；
//   · 本插件 spawn 的 → 记 lock（pid），退出时按进程树收掉。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { provisionSource, uiBuilt, venvPythonOf, runCommand, detectDesktopDataDir } from "./provision.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCK_PRODUCT = "miraihub-bridge";
const READY_PATH = "/api/app/ready";
const DEFAULT_PORT = 8790;
const instances = new Map();

function str(v) {
  return typeof v === "string" ? v.trim() : "";
}
function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

/* ────────────────────────── 路径 ────────────────────────── */

export function magpieConfigRoot(input) {
  const given = str(input?.directory) || str(input?.worktree);
  if (given) return path.resolve(given);
  return path.join(process.env.USERPROFILE || process.env.HOME || ".", ".config", "magpie");
}

export function defaultDataDir(input) {
  return path.join(magpieConfigRoot(input), "miraihub-bridge");
}

/* ────────────────────────── 探活 ────────────────────────── */

/** 判据：GET /api/app/ready 返回 2xx；不看 / 的健康页（任何 dev server 都可能 200）。 */
export async function probe(base, ms = 1500) {
  const url = `${base.replace(/\/+$/, "")}${READY_PATH}`;
  try {
    const res = await fetch(url, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(ms) });
    const text = await res.text().catch(() => "");
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    if (res.ok) return { online: true, status: res.status, body: json };
    return { online: false, status: res.status, reason: `${url} 返回 HTTP ${res.status}` };
  } catch (e) {
    return {
      online: false,
      reason: e?.name === "TimeoutError" ? `连不上 ${base}（超时）` : `连不上 ${base}（${e?.code ?? e?.message ?? "未知错误"}）`,
    };
  }
}

/* ────────────────────────── 找启动方式 ────────────────────────── */

function which(name) {
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch { /* 下一个 */ }
    }
  }
  return "";
}

function pythonOf(options) {
  return str(options.pythonPath) || which(process.platform === "win32" ? "python" : "python3") || which("python");
}

/**
 * 解析启动方式。
 * 返回 { cmd, args, cwd, label, tried } —— cmd 为空表示没找到。
 */
export function findLaunch(options = {}) {
  const tried = [];
  const repoPath = str(options.repoPath);
  const py = pythonOf(options);
  const extra = str(options.args) ? str(options.args).split(/\s+/).filter(Boolean) : [];

  const fromPathLike = (p) => {
    if (!p) return null;
    const ext = path.extname(p).toLowerCase();
    if (ext === ".py") {
      if (!py) return { error: `binaryPath 是 Python 脚本，但找不到 python；请设置 pythonPath` };
      return { cmd: py, args: [p, ...extra], cwd: path.dirname(p), label: `${py} ${path.basename(p)}` };
    }
    if (ext === ".js" || ext === ".mjs") {
      return { cmd: process.execPath, args: [p, ...extra], cwd: path.dirname(p), label: `node ${path.basename(p)}` };
    }
    return { cmd: p, args: extra, cwd: path.dirname(p), label: path.basename(p) };
  };

  const explicit = str(options.binaryPath);
  if (explicit) {
    tried.push(explicit);
    try {
      if (fs.statSync(explicit).isFile()) return { ...fromPathLike(explicit), tried };
    } catch {
      return { tried, error: `binaryPath 不存在：${explicit}` };
    }
  }

  // 源码模式：<dataDir>/src + <dataDir>/venv（搭建逻辑在 provision.mjs）
  // 顺序放在 binaryPath 之后、bin/ 之前：用户显式指定路径优先，其次才是插件代管的源码。
  if (str(options.sourceMode) === "auto") {
    const dir = str(options.dataDir);
    if (!dir) return { tried, error: "sourceMode=auto 但没传 dataDir（插件内部问题，请回报）" };
    const src = path.join(dir, "src");
    const mainPy = path.join(src, "main.py");
    const venvPy = venvPythonOf(path.join(dir, "venv"));
    tried.push(mainPy, venvPy);
    if (fs.existsSync(mainPy) && fs.existsSync(venvPy)) {
      const buildUi = str(options.buildUi) || "auto";
      if (buildUi !== "never" && !uiBuilt(src)) {
        return { tried, needsProvision: true, error: `源码已就位但后台前端没构建（缺 ${path.join(src, "admin", "ui", "dist", "index.html")}）` };
      }
      const host = str(options.host) || "127.0.0.1";
      const port = String(num(options.port, DEFAULT_PORT) || DEFAULT_PORT);
      // `--serve` 是必须的：main.py 默认模式会「后台拉起后命令返回」，插件会以为子进程死了
      return {
        cmd: venvPy,
        args: [mainPy, "--serve", "--host", host, "--port", port, ...extra],
        cwd: src,
        label: `python main.py --serve（源码模式 :${port}）`,
        source: true,
        tried,
      };
    }
    return { tried, needsProvision: true, error: `源码模式还没搭建（${src} / venv 缺失）` };
  }

  // 插件 bin/ 自带（Actions 的 sync-binary 会把上游 exe 提交到这里）
  const binDir = str(options.binDir) || path.join(HERE, "bin");
  const names = process.platform === "win32" ? ["miraihub.exe", "MiraiHub.exe"] : ["miraihub", "MiraiHub"];
  for (const name of names) {
    const p = path.join(binDir, name);
    tried.push(p);
    try {
      if (fs.statSync(p).isFile()) return { ...fromPathLike(p), tried };
    } catch { /* 下一个 */ }
  }

  // PATH
  for (const name of ["miraihub", "MiraiHub"]) {
    const p = which(name);
    tried.push(`PATH:${name}`);
    if (p) return { ...fromPathLike(p), tried };
  }

  // 源码目录 + python
  if (repoPath) {
    const main = path.join(repoPath, "main.py");
    tried.push(main);
    try {
      if (fs.statSync(main).isFile()) {
        if (!py) return { tried, error: `找到 ${main}，但找不到 python；请设置 pythonPath` };
        return { cmd: py, args: [main, ...extra], cwd: repoPath, label: `${py} main.py`, tried };
      }
    } catch { /* ignore */ }
  }

  return { tried, error: "没找到 MiraiHub：请填 binaryPath（exe/脚本），或 repoPath（源码目录）+ pythonPath" };
}

/* ────────────────────────── 运行时 ────────────────────────── */

function lockPath(dataDir) {
  return path.join(dataDir, "service.lock");
}
function readLock(dataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(lockPath(dataDir), "utf8"));
    return j && j.product === LOCK_PRODUCT ? j : null;
  } catch { return null; }
}
function writeLock(dataDir, info) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(lockPath(dataDir), JSON.stringify({ product: LOCK_PRODUCT, ...info, at: new Date().toISOString() }));
  } catch { /* ignore */ }
}
function clearLock(dataDir, pid) {
  try {
    const j = readLock(dataDir);
    if (!j || !pid || j.pid === pid) fs.rmSync(lockPath(dataDir), { force: true });
  } catch { /* ignore */ }
}
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try { spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* ignore */ }
  } else {
    try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ } }
  }
}

export function getManagedRuntime(input = {}, options = {}) {
  const dataDir = path.resolve(str(options.dataDir) || defaultDataDir(input));
  const existing = instances.get(dataDir);
  if (existing) return existing;
  const rt = createRuntime(dataDir, options);
  instances.set(dataDir, rt);
  return rt;
}

function createRuntime(dataDir, options) {
  let child = null;
  let state = null; // { base, pid, attached, label }
  let launching = null;

  const base = () => {
    const explicit = str(options.baseURL);
    if (explicit) return explicit.replace(/\/+$/, "");
    return `http://127.0.0.1:${num(options.port, DEFAULT_PORT) || DEFAULT_PORT}`;
  };

  function openLog() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      return fs.openSync(path.join(dataDir, "gateway.log"), "a");
    } catch { return "ignore"; }
  }

  const logPath = path.join(dataDir, "gateway.log");
  const appendLog = (s) => {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.appendFileSync(logPath, String(s));
    } catch { /* ignore */ }
  };

  /** 后台跑一次源码搭建（clone/pip/构建），完成自动拉起。同一时刻只跑一份。 */
  let provisioning = null;
  function ensureProvisioning() {
    if (provisioning) return provisioning;
    appendLog(`\n[provision] 开始源码搭建 ${new Date().toISOString()}\n`);
    provisioning = provisionSource({
      dataDir,
      repoUrl: str(options.sourceRepo) || undefined,
      sourceRef: str(options.sourceRef) || "main",
      pipIndex: str(options.pipIndex),
      buildUi: str(options.buildUi) || "auto",
      pythonPath: str(options.pythonPath),
      port: num(options.port, DEFAULT_PORT) || DEFAULT_PORT,
      host: str(options.host) || "127.0.0.1",
      log: appendLog,
    })
      .then(async (r) => {
        appendLog(`[provision] 完成 ${r.srcDir}（HEAD ${String(r.head || "").slice(0, 8)}）\n`);
        try {
          await launch(); // 搭好立刻起，不用等下一次钩子
        } catch (e) {
          appendLog(`[provision] 拉起失败：${e?.message ?? e}\n`);
        }
      })
      .catch((e) => appendLog(`[provision] 失败：${e?.message ?? e}\n`))
      .finally(() => { provisioning = null; });
    return provisioning;
  }

  async function launch() {
    const found = findLaunch({ ...options, dataDir });
    if (found.needsProvision) {
      ensureProvisioning();
      throw Object.assign(
        new Error(`MiraiHub 源码模式正在首次搭建（git clone + pip + 前端构建，约 5–15 分钟），完成后自动启动。\n进度：${logPath}`),
        { code: "provisioning" },
      );
    }
    if (!found.cmd) {
      throw Object.assign(new Error(found.error + `\n找过的地方：\n  ${(found.tried || []).join("\n  ")}`), { code: "no_binary" });
    }
    const existing = await probe(base(), 1200);
    if (existing.online) {
      state = { base: base(), pid: 0, attached: true, label: found.label, source: !!found.source };
      return state;
    }

    const log = openLog();
    const env = { ...process.env };
    if (found.source) {
      // 源码模式默认把数据放在 repo/data；如果本机已有桌面版数据目录，直接指过去，账号不用迁移
      const hint = detectDesktopDataDir();
      if (hint) env.WORKBUDDY_DESKTOP_DATA = hint;
    }
    child = spawn(found.cmd, found.args, {
      cwd: found.cwd || dataDir,
      stdio: ["ignore", log, log],
      windowsHide: true,
      detached: process.platform !== "win32",
      env,
    });
    const pid = child.pid;
    writeLock(dataDir, { pid, base: base(), label: found.label });
    child.on("exit", () => { clearLock(dataDir, pid); child = null; });
    const onExit = () => { try { killTree(pid); } catch { /* ignore */ } };
    process.once("exit", onExit);

    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const p = await probe(base(), 700);
      if (p.online) {
        state = { base: base(), pid, attached: false, label: found.label, source: !!found.source };
        return state;
      }
      if (child === null) break; // 进程已退出
    }
    throw new Error(`MiraiHub 没在 ${Math.round((80 * 250) / 1000)}s 内就绪（${base()}）\n命令：${found.label}\n日志：${path.join(dataDir, "gateway.log")}`);
  }

  return {
    dataDir,
    async ensure() {
      if (options.autoStart === false) {
        const p = await probe(base(), 1500);
        if (p.online) return (state = { base: base(), pid: 0, attached: true, label: "existing" });
        throw new Error(`MiraiHub 没在运行（${base()}），且 autoStart 已关闭`);
      }
      if (state) {
        const p = await probe(state.base, 1200);
        if (p.online) return state;
        state = null;
      }
      // 源码模式：没搭建就先在后台搭，钩子立刻返回可读提示而不是等 15 分钟超时
      if (str(options.sourceMode) === "auto") {
        const src = path.join(dataDir, "src");
        const buildUi = str(options.buildUi) || "auto";
        const ready =
          fs.existsSync(path.join(src, "main.py")) &&
          fs.existsSync(venvPythonOf(path.join(dataDir, "venv"))) &&
          (buildUi === "never" || uiBuilt(src));
        if (!ready) {
          const p = await probe(base(), 800);
          if (p.online) return (state = { base: base(), pid: 0, attached: true, label: "existing" });
          ensureProvisioning();
          throw Object.assign(
            new Error(`MiraiHub 源码模式正在首次搭建（git clone + pip + 前端构建，约 5–15 分钟），完成后自动启动。\n进度：${logPath}`),
            { code: "provisioning" },
          );
        }
      }
      const lock = readLock(dataDir);
      if (lock?.pid && pidAlive(lock.pid)) {
        const p = await probe(base(), 1200);
        if (p.online) return (state = { base: base(), pid: lock.pid, attached: true, label: lock.label || "existing" });
      }
      if (!launching) {
        launching = launch().finally(() => { launching = null; });
      }
      return launching;
    },
    async stop() {
      if (!state || state.attached || !state.pid) return false;
      if (state.source) {
        // main.py 是监督进程：先请求它正常排空退出（在途请求不被砍），超时才 taskkill 整棵树
        try {
          await runCommand(
            venvPythonOf(path.join(dataDir, "venv")),
            [path.join(dataDir, "src", "main.py"), "--stop"],
            { cwd: path.join(dataDir, "src"), timeoutMs: 30_000 },
          );
        } catch { /* ignore */ }
        for (let i = 0; i < 12; i++) {
          const p = await probe(state.base, 600);
          if (!p.online) break;
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      killTree(state.pid);
      clearLock(dataDir, state.pid);
      state = null;
      return true;
    },
    status() {
      return state;
    },
  };
}
