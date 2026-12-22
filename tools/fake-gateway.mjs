// 假 MiraiHub：只实现桥接插件用到的 5 个接口，供测试用。
// 用法：node fake-gateway.mjs --port 18790 [--key sk-test]
import { createServer } from "node:http";

const argv = process.argv.slice(2);
const get = (name, def = "") => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const port = Number(get("--port", "18790"));
const key = get("--key", "sk-test");

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}
function authed(req) {
  const a = req.headers.authorization || "";
  const x = req.headers["x-api-key"] || "";
  return a === `Bearer ${key}` || x === key;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/api/app/ready") {
    return send(res, 200, { ok: true, service: "miraihub" });
  }
  if (url.pathname.startsWith("/v1/") && !authed(req)) {
    return send(res, 401, { error: { message: "invalid api key", type: "auth_error" } });
  }
  if (req.method === "GET" && url.pathname === "/v1/models") {
    return send(res, 200, {
      object: "list",
      data: [
        { id: "gpt-4o-mini", object: "model", owned_by: "miraihub", context_window: 128000, max_output_tokens: 16384 },
        { id: "deepseek-chat", object: "model", owned_by: "miraihub", context_window: 64000, max_output_tokens: 8192 },
      ],
    });
  }
  if (req.method === "GET" && url.pathname === "/v1/balance") {
    return send(res, 200, {
      object: "balance",
      source: "gateway_snapshot",
      unit: "credits",
      balance: 5420,
      balance_remain: 5420,
      upstream_balance_remain: 6100,
      balance_total: 8000,
      account_count: 3,
      shared_pool: true,
      snapshot_complete: true,
      key_quota: { unlimited: false, limit: 6000, used: 580, remaining: 5420 },
    });
  }
  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    let buf = "";
    for await (const c of req) buf += c;
    let body = {};
    try { body = JSON.parse(buf || "{}"); } catch { /* ignore */ }
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ id: "chatcmpl-fake", choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: " from miraihub" }, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    return send(res, 200, {
      id: "chatcmpl-fake",
      object: "chat.completion",
      model: body.model || "gpt-4o-mini",
      choices: [{ index: 0, message: { role: "assistant", content: "hi from miraihub" }, finish_reason: "stop" }],
    });
  }
  send(res, 404, { error: { message: "not found" } });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[fake-miraihub] http://127.0.0.1:${port} key=${key}`);
});
