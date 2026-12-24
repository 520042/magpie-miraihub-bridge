/**
 * provision.mjs —— 源码模式：把 MiraiHub 从 GitHub 拉下来、装依赖、构建后台前端、生成 .env。
 *
 * 背景（2026-12-24 用户要求）：「MiraiHub 没法通过插件直接进行源码搭建吗？」——
 * 上游只发 Windows exe / Android apk，Linux 只有 Docker 或源码两条路。这个文件就是
 * 「源码那条路」的自动化：插件不再要求用户手工 `git clone` + `pip install` + `pnpm build`。
 *
 * 步骤（每一步都可单独跳过/复用，失败给出可读原因）：
 *   1. `git clone --depth 1 --branch <ref>` 到 `<dataDir>/src`；已存在则 `fetch --depth 1` + `reset --hard FETCH_HEAD`
 *   2. `<dataDir>/venv` 建虚拟环境（用 `pythonPath` 或 PATH 里的 python3/python）
 *   3. `requirements.txt` 的 sha256 变了才 `pip install -r`（默认官方源，可配 `pipIndex`）
 *   4. `admin/ui/dist/index.html` 不存在（或 `admin/ui/src` 跟着上游变了）才 `npm install` + `npm run build`；
 *      `buildUi:"never"` 时完全跳过，由用户自己构建
 *   5. 生成 `<src>/.env`：`ADMIN_PASSWORD` / `ADMIN_JWT_SECRET` 随机生成且**只生成一次**（后面重跑不覆盖），
 *      `ADMIN_HOST/ADMIN_PORT` 跟随插件选项
 *
 * 设计约束：
 *   · 一次搭建 5–15 分钟（clone + pip + npm），不能阻塞 HTTP 钩子 → managed.mjs 里放到后台跑，
 *     钩子先报「正在搭建」，完成后自动拉起；进度写 `gateway.log`。
 *   · **不重建已构建的前端**：`admin/ui/dist` 是 gitignore 的产物，`git reset --hard` 不会删它；
 *     只有上游真改了 `admin/ui` 才重建，避免每次启动都跑一遍 vite。
 *   · `.env` 里的管理员口令只打印一次（写进日志），之后原样保留；忘了我也不改，避免把用户锁在外面。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

const DEFAULT_REPO = "https://github.com/xiaofan6ya/MiraiHub.git";

/* ────────────────────────── 纯函数（可单测） ────────────────────────── */

/** venv 里的 python 路径：Windows 在 Scripts/，POSIX 在 bin/。 */
export function venvPythonOf(venvDir, platform = process.platform) {
  return platform === "win32"
    ? path.join(venvDir, "Scripts", "python.exe")
    : path.join(venvDir, "bin", "python");
}

export function venvPipOf(venvDir, platform = process.platform) {
  return platform === "win32"
    ? path.join(venvDir, "Scripts", "pip.exe")
    : path.join(venvDir, "bin", "pip");
}

/** 判断「后台前端已构建」的唯一判据：`admin/ui/dist/index.html` 存在。 */
export function uiBuilt(srcDir) {
  return fs.existsSync(path.join(srcDir, "admin", "ui", "dist", "index.html"));
}

/** 生成/合并 `.env` 文本：已有键值原样保留，只补缺与覆盖 host/port。 */
export function mergeEnv(existing, { host = "127.0.0.1", port = 8790, username = "admin" } = {}) {
  const map = new Map();
  const order = [];
  for (const line of String(existing ?? "").split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#") || !line.includes("=")) continue;
    const i = line.indexOf("=");
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1);
    if (!map.has(k)) order.push(k);
    map.set(k, v);
  }
  const set = (k, v) => {
    if (!map.has(k)) order.push(k);
    map.set(k, v);
  };
  // 随机口令只在缺失时生成；已有值一律保留（不把用户锁在外面）
  const rnd = (n) => crypto.randomBytes(n).toString("hex");
  if (!map.get("ADMIN_PASSWORD")) set("ADMIN_PASSWORD", rnd(9)); // 18 hex 字符
  if (!map.get("ADMIN_JWT_SECRET") || map.get("ADMIN_JWT_SECRET").length < 32) {
    set("ADMIN_JWT_SECRET", rnd(24)); // 48 hex 字符
  }
  if (!map.get("ADMIN_USERNAME")) set("ADMIN_USERNAME", username);
  set("ADMIN_HOST", host);
  set("ADMIN_PORT", String(port));

  const lines = order.map((k) => `${k}=${map.get(k)}`);
  return { text: lines.join("\n") + "\n", created: !String(existing ?? "").trim(), env: map };
}

export function sha256Text(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function sha256File(p) {
  try {
    return sha256Text(fs.readFileSync(p));
  } catch {
    return "";
  }
}

/** 桌面版/源码版共用的数据目录（存在就复用，账号不用迁移）。 */
export function detectDesktopDataDir(platform = process.platform, env = process.env) {
  if (env.WORKBUDDY_DESKTOP_DATA) return env.WORKBUDDY_DESKTOP_DATA;
  const home = env.USERPROFILE || env.HOME || "";
  if (!home) return "";
  if (platform === "win32") {
    const p = path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "WorkBuddy2API");
    return fs.existsSync(p) ? p : "";
  }
  if (platform === "darwin") {
    const p = path.join(home, "Library", "Application Support", "MiraiHub");
    return fs.existsSync(p) ? p : "";
  }
  const p = path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "miraihub");
  return fs.existsSync(p) ? p : "";
}

function which(name, env = process.env) {
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of String(env.PATH || "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {
        /* 下一个 */
      }
    }
  }
  return "";
}

/* ────────────────────────── 命令执行 ────────────────────────── */

/**
 * 跑一个命令，输出逐行转给 log（网关日志），返回 { code, out }。
 * 超时直接 kill，避免 pip/npm 卡死把搭建流程吊住。
 */
export function runCommand(cmd, args, { cwd, env, log, timeoutMs = 900_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: { ...process.env, ...(env || {}) },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return resolve({ code: -1, out: String(e?.message ?? e) });
    }
    let out = "";
    const eat = (d) => {
      const s = d.toString();
      out += s;
      if (out.length > 200_000) out = out.slice(-200_000);
      log?.(s);
    };
    child.stdout?.on("data", eat);
    child.stderr?.on("data", eat);
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: out + String(e?.message ?? e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

function readState(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "source-state.json"), "utf8"));
  } catch {
    return {};
  }
}

function writeState(dataDir, obj) {
  fs.mkdirSync(dataDir, { recursive: true });
  const p = path.join(dataDir, "source-state.json");
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, p);
}

/* ────────────────────────── 主流程 ────────────────────────── */

export async function provisionSource({
  dataDir,
  repoUrl = DEFAULT_REPO,
  sourceRef = "main",
  pipIndex = "",
  buildUi = "auto",
  pythonPath = "",
  port = 8790,
  host = "127.0.0.1",
  log = () => {},
  run = runCommand,
} = {}) {
  if (!dataDir) throw new Error("provisionSource 需要 dataDir");
  const src = path.join(dataDir, "src");
  const venv = path.join(dataDir, "venv");
  const venvPy = venvPythonOf(venv);
  const say = (m) => log(`[provision] ${m}\n`);
  const state = readState(dataDir);
  state.repoUrl = repoUrl;
  state.ref = sourceRef;

  const git = which("git");
  if (!git) throw new Error("源码模式需要 git：当前 PATH 里没有 git（Windows 装 Git for Windows 后重开 Magpie）");

  /* 1. clone / pull */
  let oldHead = "";
  if (!fs.existsSync(path.join(src, ".git"))) {
    say(`clone ${repoUrl} (${sourceRef}) → ${src}`);
    try { fs.rmSync(src, { recursive: true, force: true }); } catch { /* ignore */ }
    const r = await run(git, ["clone", "--depth", "1", "--branch", sourceRef, repoUrl, src], { log });
    if (r.code !== 0) throw new Error(`git clone 失败（exit ${r.code}）：${tail(r.out)}`);
  } else {
    oldHead = await headOf(git, src, run);
    say(`fetch ${sourceRef} …`);
    const f = await run(git, ["-C", src, "fetch", "--depth", "1", "origin", sourceRef], { log, timeoutMs: 300_000 });
    if (f.code === 0) {
      const rs = await run(git, ["-C", src, "reset", "--hard", "FETCH_HEAD"], { log });
      if (rs.code !== 0) say(`reset 失败（继续用现有源码）：${tail(rs.out)}`);
    } else {
      say(`fetch 失败（离线？继续用现有源码）：${tail(f.out)}`);
    }
  }
  const newHead = await headOf(git, src, run);
  state.head = newHead;
  const changed = oldHead && newHead && oldHead !== newHead
    ? await diffNames(git, src, oldHead, newHead, run)
    : null;
  if (oldHead && oldHead === newHead) say("源码已是最新");

  /* 2. venv */
  const basePy = pythonPath || which("python3") || which("python") || which("py");
  if (!basePy) throw new Error("源码模式需要 Python 3：PATH 里没有 python3/python（或用选项 pythonPath 指定）");
  if (!fs.existsSync(venvPy)) {
    say(`创建虚拟环境 ${venv}`);
    const v = await run(basePy, ["-m", "venv", venv], { log, timeoutMs: 300_000 });
    if (v.code !== 0) throw new Error(`建 venv 失败（exit ${v.code}）：${tail(v.out)}`);
  }

  /* 3. pip */
  const reqPath = path.join(src, "requirements.txt");
  const reqSha = sha256File(reqPath);
  if (state.reqSha !== reqSha || !state.pipOk) {
    say("安装 Python 依赖（pip install -r requirements.txt）…");
    const args = ["-m", "pip", "install", "-r", reqPath];
    if (pipIndex) args.push("--index-url", pipIndex);
    const p = await run(venvPy, args, { env: { PIP_DISABLE_PIP_VERSION_CHECK: "1" }, log, timeoutMs: 1_800_000 });
    if (p.code !== 0) throw new Error(`pip install 失败（exit ${p.code}）：${tail(p.out)}`);
    state.pipOk = true;
    state.reqSha = reqSha;
  } else {
    say("Python 依赖未变，跳过 pip");
  }

  /* 4. 后台前端 */
  const uiDir = path.join(src, "admin", "ui");
  const uiTouched = !changed ? !uiBuilt(src) : changed.some((f) => f.startsWith("admin/ui/"));
  if (buildUi === "never") {
    if (!uiBuilt(src)) say("buildUi=never 且 admin/ui/dist 缺失：/admin 会 404，请自行构建");
  } else if (!uiBuilt(src) || (changed && uiTouched)) {
    const pkg = which("npm") || which("pnpm");
    if (!pkg) throw new Error("构建后台前端需要 Node（npm/pnpm）：PATH 里都没有；或用 buildUi:\"never\" 自己构建");
    say(`安装前端依赖并构建（${path.basename(pkg)}，admin/ui）…`);
    const inst = await run(pkg, ["install", "--no-audit", "--no-fund"], { cwd: uiDir, log, timeoutMs: 1_800_000 });
    if (inst.code !== 0) throw new Error(`前端依赖安装失败（exit ${inst.code}）：${tail(inst.out)}`);
    const b = await run(pkg, ["run", "build"], { cwd: uiDir, log, timeoutMs: 1_200_000 });
    if (b.code !== 0) throw new Error(`前端构建失败（exit ${b.code}）：${tail(b.out)}`);
  } else {
    say("后台前端已构建，跳过 npm build");
  }

  /* 5. .env */
  const envPath = path.join(src, ".env");
  let existing = "";
  try { existing = fs.readFileSync(envPath, "utf8"); } catch { /* 首次 */ }
  const merged = mergeEnv(existing, { host, port });
  if (merged.created || existing !== merged.text) {
    fs.writeFileSync(envPath, merged.text, { encoding: "utf8", mode: 0o600 });
    if (merged.created) say(`已生成 ${envPath}（后台账号 admin / 口令见下一行）`);
  }
  const password = merged.env.get("ADMIN_PASSWORD") || "";
  if (merged.created) say(`ADMIN_PASSWORD=${password}`);

  state.provisionedAt = new Date().toISOString();
  writeState(dataDir, state);

  return {
    srcDir: src,
    mainPy: path.join(src, "main.py"),
    python: venvPy,
    envPath,
    password: merged.created ? password : "",
    head: newHead,
    dataDirHint: detectDesktopDataDir(),
  };
}

async function headOf(git, src, run) {
  const r = await run(git, ["-C", src, "rev-parse", "HEAD"], { timeoutMs: 30_000 });
  return r.code === 0 ? r.out.trim().split(/\s+/).pop() : "";
}

async function diffNames(git, src, from, to, run) {
  const r = await run(git, ["-C", src, "diff", "--name-only", from, to], { timeoutMs: 60_000 });
  return r.code === 0 ? r.out.split(/\r?\n/).filter(Boolean) : [];
}

function tail(text, n = 500) {
  const s = String(text ?? "").trim();
  return s.length > n ? "…" + s.slice(-n) : s;
}