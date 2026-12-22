// MiraiHub 桥接的钩子测试：不需要真 MiraiHub，起一个假网关即可。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import plugin, { parseEndpoint, windowsFromBalance } from "../index.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const KEY = "sk-test";

async function startFake() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [join(HERE, "fake-gateway.mjs"), "--port", String(port), "--key", KEY], {
    stdio: "ignore",
    windowsHide: true,
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${base}/api/app/ready`, { signal: AbortSignal.timeout(400) });
      if (r.ok) return { base, stop: () => child.kill() };
    } catch { /* 还没起 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`假 MiraiHub 没起来（${base}）`);
}

function fakeInput() {
  return {
    directory: mkdtempSync(join(tmpdir(), "miraihub-")),
    magpie: { option: () => undefined },
    client: { auth: { get: async () => ({ data: null }), set: async () => {} } },
  };
}

test("parseEndpoint: 地址+key / 只给 key / 空", () => {
  assert.deepEqual(parseEndpoint("http://127.0.0.1:8790", "http://x:1 sk-a"), { base: "http://x:1", key: "sk-a", manual: true });
  assert.deepEqual(parseEndpoint("http://127.0.0.1:8790", "sk-a"), { base: "http://127.0.0.1:8790", key: "sk-a", manual: false });
  assert.deepEqual(parseEndpoint("http://127.0.0.1:8790", ""), { base: "http://127.0.0.1:8790", key: "", manual: false });
});

test("windowsFromBalance: 可用积分 / 上游余额 / 账号数", () => {
  const ws = windowsFromBalance({
    balance: 100, upstream_balance_remain: 120, account_count: 2,
    key_quota: { unlimited: false, limit: 500 },
  });
  assert.equal(ws[0].name, "可用积分");
  assert.equal(ws[0].amount, 100);
  assert.equal(ws[0].limit, 500);
  assert.ok(ws.some((w) => w.name === "上游余额" && w.balance === 120));
  assert.ok(ws.some((w) => w.name === "绑定账号"));
});

test("钩子：config / auth.methods / usage / models / loader 透传", async () => {
  const fake = await startFake();
  try {
    const hooks = await plugin(fakeInput(), { autoStart: false, baseURL: fake.base, apiKey: KEY, port: 0 });

    const cfg = {};
    await hooks.config(cfg);
    assert.equal(cfg.provider.miraihub.npm, "@ai-sdk/openai-compatible");
    assert.equal(cfg.provider.miraihub.api, `${fake.base}/v1`);

    assert.equal(hooks.auth.provider, "miraihub");
    assert.equal(hooks.auth.methods.length, 1);

    const auth = { key: `${fake.base} ${KEY}` };
    const us = await hooks.auth.usage(auth);
    assert.ok(Array.isArray(us.windows));
    assert.equal(us.windows[0].amount, 5420);

    const models = await hooks.provider.models({ models: {} }, { auth });
    assert.ok(models["gpt-4o-mini"]);
    assert.equal(models["gpt-4o-mini"].providerID, "miraihub");

    const loader = await hooks.loader(async () => auth);
    const resp = await loader.fetch(`${fake.base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-mini", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(resp.status, 200);
    const j = await resp.json();
    assert.equal(j.choices[0].message.content, "hi from miraihub");

    const bad = await hooks.auth.usage({ key: `${fake.base} wrong-key` });
    assert.ok(bad.error && /401|无效|Key/i.test(bad.error));
  } finally {
    fake.stop();
  }
});
