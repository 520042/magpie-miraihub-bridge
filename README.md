# magpie-miraihub-bridge

> 把本机 [MiraiHub](https://github.com/xiaofan6ya/MiraiHub)（多平台聚合网关）桥接成 Magpie 供应商：
> **托管启动、模型清单、积分总览**。
>
> 插件不懂上游协议，只按 HTTP 接口消费；MiraiHub 本身保持独立，可自行升级。

```sh
magpie plugin add github:520042/magpie-miraihub-bridge
```

| 项 | 值 |
|---|---|
| 包名 | `magpie-miraihub-bridge` |
| provider id | `miraihub` |
| 默认地址 | `http://127.0.0.1:8790`（MiraiHub 托管网关） |
| 鉴权 | `Authorization: Bearer <API Key>` 或 `X-API-Key` |

## 侧栏页（magpie.page）与管理后台入口

- `package.json` 的 `magpie.page` 声明了侧栏页「MiraiHub 管理后台」，`service: {port: 8790, option: "port"}`。
- 通过 `magpie web` 远程访问时，`page/boot.js` 用 `window.magpie.service` 跳到 `<service>/admin`（走 magpie 公网入口，无需另开端口）；
  桌面窗口里 `service` 为空，回落 `http://127.0.0.1:<port>/admin`。
- 插件选项 `adminUrl`（完整公网后台地址，如 `https://hub.example.com/admin`）可选；空则 `keysUrl` 用本机 `/admin`。

## 接口映射

| 用途 | MiraiHub 端点 | 插件行为 |
|---|---|---|
| 模型 | `GET /v1/models` | 转成 Magpie 模型表（保留上下文/输出上限、reasoning 变体） |
| 对话 | `POST /v1/chat/completions` | 原样透传（含 SSE）；`/v1/responses`、`/v1/messages` 同理由 Magpie 按 base 拼接后透传 |
| 积分 | `GET /v1/balance` | 转成窗口：可用积分、上游余额、绑定账号数、Key 配额 |
| 管理 | `/admin` | 卡片上的「打开管理后台」链接 |

`/v1/balance` 关键字段（实测于源码）：`balance`、`upstream_balance_remain`、`balance_total`、`account_count`、`key_quota{unlimited,limit,used,remaining}`。

## 托管启动

插件按以下顺序找启动方式：

1. 插件设置 `binaryPath`（exe；`.py` 走 `pythonPath`；`.mjs/.js` 走当前 Node）
2. 插件目录 `bin/miraihub.exe` / `bin/MiraiHub.exe`
3. `PATH` 里的 `miraihub` / `MiraiHub`
4. `repoPath` 目录下的 `main.py` + `pythonPath`（或 PATH 里的 python）

就绪判据：`GET /api/app/ready` 返回 2xx（不看端口上是否 2xx，避免误认别的服务）。

所有权：已在运行的 MiraiHub 只 attach、不接管、退出不关；本插件 spawn 的那份会记 `service.lock`，退出时按进程树收掉。

登录方式只有一种：填 `地址 空格 API Key`（只填 Key 则用 `127.0.0.1:8790`）。
`authorize()` 会**先尝试拉起网关**，再用 `/v1/models` 校验 Key；Key 需要先在 MiraiHub 的 `/admin` 里创建。

## 插件选项

| 键 | 默认 | 说明 |
|---|---|---|
| `autoStart` | `true` | 登录/刷新时按需拉起 MiraiHub |
| `binaryPath` | `""` | exe / `.py` / `.mjs` 绝对路径 |
| `repoPath` | `""` | MiraiHub 源码目录（配合 `main.py` + python） |
| `pythonPath` | `""` | 指定 python 解释器 |
| `args` | `""` | 追加启动参数（空格分隔） |
| `port` | `8790` | 只用于拼接默认 base（不注入上游配置） |
| `baseURL` | `http://127.0.0.1:8790` | 默认网关地址 |
| `apiKey` | `""` | 兜底 Key（通常由登录写入） |

## 数据目录

`<magpie 配置>/miraihub-bridge/`：`service.lock`（pid）、`gateway.log`（子进程输出）。
不改 MiraiHub 自己的配置与数据库。

## 测试

```sh
node --test tools/*.test.mjs
# hooks.test.mjs   — 端点解析 / 窗口映射 / 钩子（自带假 MiraiHub）
# managed.test.mjs — 找启动方式 / spawn / 就绪 / 关闭
```

## 已知限制

- 不替代 MiraiHub 的账号池与风控；账号、签到、模型规则都在 MiraiHub `/admin`。
- 若 MiraiHub 改了 `/v1/balance` 或 `/v1/models` 的字段，需要同步改 `index.mjs` 的映射函数。
- 不支持自动下载 MiraiHub；二进制或源码目录由你提供。

MIT License.
