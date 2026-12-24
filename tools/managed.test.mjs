// 托管启动测试：真的 spawn 一个假 MiraiHub（Node 脚本），验证 找→起→探活→关闭。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getManagedRuntime, findLaunch, probe } from "../managed.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("findLaunch: 显式 binaryPath（node 脚本）优先", () => {
  const p = join(HERE, "fake-gateway.mjs");
  const f = findLaunch({ binaryPath: p, args: "--port 18001" });
  assert.equal(f.cmd, process.execPath);
  assert.deepEqual(f.args, [p, "--port", "18001"]);
});

test("findLaunch: 找不到时给出可执行提示", () => {
  // binDir 指到空目录：仓库里现在带着 Actions 同步来的 bin/miraihub.exe，
  // 不注入就会命中它，这条用例就变成「永远找不到」的反证了。
  const empty = mkdtempSync(join(tmpdir(), "miraihub-nobin-"));
  const f = findLaunch({ binaryPath: "", repoPath: "", pythonPath: "", binDir: empty });
  assert.equal(f.cmd, undefined);
  assert.ok(/miraihub|binaryPath|repoPath/i.test(f.error));
});

test("findLaunch: 仓库 bin/miraihub.exe（同步产物）会被选中", () => {
  const dir = mkdtempSync(join(tmpdir(), "miraihub-bin-"));
  const name = process.platform === "win32" ? "miraihub.exe" : "miraihub";
  const target = join(dir, name);
  writeFileSync(target, "MZ\x90\x00fake");
  const f = findLaunch({ binaryPath: "", repoPath: "", pythonPath: "", binDir: dir });
  assert.equal(f.cmd, target);
  assert.equal(f.label, name);
});

test("ensure: spawn 假网关 → /api/app/ready 就绪 → stop 收进程", async () => {
  const port = 18000 + Math.floor(Math.random() * 500);
  const input = { directory: mkdtempSync(join(tmpdir(), "miraihub-rt-")) };
  const rt = getManagedRuntime(input, {
    binaryPath: join(HERE, "fake-gateway.mjs"),
    args: `--port ${port}`,
    baseURL: `http://127.0.0.1:${port}`,
    autoStart: true,
  });
  const st = await rt.ensure();
  assert.equal(st.base, `http://127.0.0.1:${port}`);
  assert.equal(st.attached, false);
  assert.ok(st.pid > 0);

  const p = await probe(st.base);
  assert.equal(p.online, true);

  // 第二次 ensure 复用同一个 runtime（不重复 spawn）
  const st2 = await rt.ensure();
  assert.equal(st2.pid, st.pid);

  const killed = await rt.stop();
  assert.equal(killed, true);
  for (let i = 0; i < 40; i++) {
    const q = await probe(st.base, 300);
    if (!q.online) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal((await probe(st.base, 300)).online, false);
});
