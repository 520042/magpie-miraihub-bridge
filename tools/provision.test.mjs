import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import {
  venvPythonOf,
  uiBuilt,
  mergeEnv,
  sha256Text,
  detectDesktopDataDir,
  provisionSource,
} from "../provision.mjs";

test("venv python 路径按平台区分", () => {
  assert.equal(venvPythonOf("C:/x/venv", "win32"), join("C:/x/venv", "Scripts", "python.exe"));
  assert.equal(venvPythonOf("/opt/venv", "linux"), join("/opt/venv", "bin", "python"));
});

test("uiBuilt 只看 admin/ui/dist/index.html", () => {
  const dir = mkdtempSync(join(tmpdir(), "miraihub-ui-"));
  assert.equal(uiBuilt(dir), false);
  mkdirSync(join(dir, "admin", "ui", "dist"), { recursive: true });
  assert.equal(uiBuilt(dir), false); // 目录在、产物不在
  writeFileSync(join(dir, "admin", "ui", "dist", "index.html"), "<html></html>");
  assert.equal(uiBuilt(dir), true);
});

test("mergeEnv：首跑生成口令与 JWT，二跑原样保留，host/port 跟随选项", () => {
  const first = mergeEnv("", { host: "127.0.0.1", port: 8790 });
  assert.equal(first.created, true);
  assert.match(first.env.get("ADMIN_PASSWORD"), /^[0-9a-f]{18}$/);
  assert.ok(first.env.get("ADMIN_JWT_SECRET").length >= 32);
  assert.ok(first.text.includes("ADMIN_PORT=8790"));

  const second = mergeEnv(first.text, { host: "0.0.0.0", port: 8899 });
  assert.equal(second.created, false);
  assert.equal(second.env.get("ADMIN_PASSWORD"), first.env.get("ADMIN_PASSWORD"), "不能把口令改掉");
  assert.equal(second.env.get("ADMIN_JWT_SECRET"), first.env.get("ADMIN_JWT_SECRET"));
  assert.ok(second.text.includes("ADMIN_PORT=8899"), "端口要跟插件选项同步");
  assert.ok(second.text.includes("ADMIN_HOST=0.0.0.0"));
  // 幂等：同样输入再来一次，文本不变
  assert.equal(mergeEnv(second.text, { host: "0.0.0.0", port: 8899 }).text, second.text);
});

test("mergeEnv：已有弱 JWT 会被换成长随机串，已有 .env 不丢其它键", () => {
  const src = "ADMIN_PASSWORD=keepme\nADMIN_JWT_SECRET=short\nOTHER=1\n";
  const r = mergeEnv(src, { port: 8790 });
  assert.equal(r.env.get("ADMIN_PASSWORD"), "keepme");
  assert.ok(r.env.get("ADMIN_JWT_SECRET").length >= 32);
  assert.ok(r.text.includes("OTHER=1"));
});

test("sha256Text 稳定", () => {
  assert.equal(sha256Text("abc"), sha256Text("abc"));
  assert.notEqual(sha256Text("abc"), sha256Text("abd"));
  assert.equal(sha256Text("").length, 64);
});

test("detectDesktopDataDir：显式 env 优先，其余不存在返回空串", () => {
  assert.equal(detectDesktopDataDir("win32", { WORKBUDDY_DESKTOP_DATA: "D:/data" }), "D:/data");
  const r = detectDesktopDataDir("win32", { LOCALAPPDATA: join(tmpdir(), "no-such-localappdata"), USERPROFILE: "C:/x" });
  assert.equal(r, "");
});

test("provisionSource：clone→venv→pip→（已构建则跳过 npm）→.env，口令只生成一次", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "miraihub-prov-"));
  const calls = [];
  const run = async (cmd, args, opts = {}) => {
    calls.push([basename(cmd), ...args].join(" "));
    // git clone：造出一份"源码"
    if (args[0] === "clone") {
      const src = args[args.length - 1];
      mkdirSync(join(src, ".git"), { recursive: true });
      writeFileSync(join(src, "main.py"), "print('x')\n");
      writeFileSync(join(src, "requirements.txt"), "fastapi\n");
      mkdirSync(join(src, "admin", "ui", "dist"), { recursive: true });
      writeFileSync(join(src, "admin", "ui", "dist", "index.html"), "<html></html>");
      return { code: 0, out: "" };
    }
    if (args[0] === "-C" && args.includes("rev-parse")) return { code: 0, out: "abc1234\n" };
    if (args[0] === "-C" && args.includes("diff")) return { code: 0, out: "" };
    if (args[0] === "-m" && args[1] === "venv") {
      const venvPy = venvPythonOf(args[args.length - 1]);
      mkdirSync(dirname(venvPy), { recursive: true });
      writeFileSync(venvPy, "");
      return { code: 0, out: "" };
    }
    return { code: 0, out: "" };
  };

  const r1 = await provisionSource({ dataDir, run, log: () => {} });
  assert.ok(existsSync(join(dataDir, "src", "main.py")));
  assert.ok(existsSync(r1.envPath));
  const env1 = readFileSync(r1.envPath, "utf8");
  assert.match(env1, /ADMIN_PASSWORD=[0-9a-f]{18}/);
  assert.match(env1, /ADMIN_PORT=8790/);
  assert.equal(r1.password.length, 18, "首次生成的口令要回传（好在日志里显示一次）");
  assert.ok(!calls.some((c) => c.startsWith("npm")), "dist 已存在时不该跑 npm build");

  // 第二跑：不应该重新生成口令，也不该重装依赖（requirements 未变）
  const r2 = await provisionSource({ dataDir, run, log: () => {} });
  assert.equal(r2.password, "", "已有 .env 时不再回传口令");
  assert.equal(readFileSync(r2.envPath, "utf8"), env1);
  const pipRuns = calls.filter((c) => c.includes("pip") && c.includes("install")).length;
  assert.equal(pipRuns, 1, "第二次应跳过 pip（requirements.txt 没变）");
});

test("provisionSource：buildUi=never 且没有 dist 时不跑 npm、也不报错", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "miraihub-prov2-"));
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([basename(cmd), ...args].join(" "));
    if (args[0] === "clone") {
      const src = args[args.length - 1];
      mkdirSync(join(src, ".git"), { recursive: true });
      writeFileSync(join(src, "main.py"), "");
      writeFileSync(join(src, "requirements.txt"), "fastapi\n");
      return { code: 0, out: "" };
    }
    if (args[0] === "-C" && args.includes("rev-parse")) return { code: 0, out: "deadbee\n" };
    if (args[0] === "-m" && args[1] === "venv") {
      const venvPy = venvPythonOf(args[args.length - 1]);
      mkdirSync(dirname(venvPy), { recursive: true });
      writeFileSync(venvPy, "");
      return { code: 0, out: "" };
    }
    return { code: 0, out: "" };
  };
  await provisionSource({ dataDir, run, buildUi: "never", log: () => {} });
  assert.ok(!calls.some((c) => c.startsWith("npm")), "buildUi=never 不该构建前端");
});