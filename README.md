# magpie-miraihub-bridge

> 把本机 [MiraiHub](https://github.com/xiaofan6ya/MiraiHub)（多平台聚合网关）桥接成 Magpie 供应商：
> **托管启动、模型清单、积分总览**。
>
> 插件不懂上游协议，只按 HTTP 接口消费；MiraiHub 二进制由本仓库的 Actions 自动同步进 `bin/`，
> 跟着 Magpie 的插件更新一起到本机（也可以自己指定 exe 路径，见「托管启动」）。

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

1. 插件设置 `binaryPath`（exe；`.py` 走 `pythonPath`；`.mjs/.js` 走当前 Node）——**留空才会用插件自带的 `bin/miraihub.exe`**
2. 插件目录 `bin/miraihub.exe` / `bin/MiraiHub.exe`（由下面的 Actions 自动同步）
3. `PATH` 里的 `miraihub` / `MiraiHub`
4. `repoPath` 目录下的 `main.py` + `pythonPath`（或 PATH 里的 python）

就绪判据：`GET /api/app/ready` 返回 2xx（不看端口上是否 2xx，避免误认别的服务）。

所有权：已在运行的 MiraiHub 只 attach、不接管、退出不关；本插件 spawn 的那份会记 `service.lock`，退出时按进程树收掉。

登录方式只有一种：填 `地址 空格 API Key`（只填 Key 则用 `127.0.0.1:8790`）。
`authorize()` 会**先尝试拉起网关**，再用 `/v1/models` 校验 Key；Key 需要先在 MiraiHub 的 `/admin` 里创建。

## 二进制自动同步（Actions → `bin/miraihub.exe`）

`.github/workflows/sync-binary.yml` 每 6 小时（UTC 每 6h 的第 41 分）跑 `tools/sync-binary.mjs`：

| 步 | 做什么 |
|---|---|
| 查 | `api.github.com/repos/xiaofan6ya/MiraiHub/releases`，跳过 draft/prerelease，按 semver 取最大 |
| 配 | 资产名必须**完全等于** `miraihub-<tag 版本>-windows-x64.exe`（对不上就不算，防拿旧包当新版） |
| 校验 | sha256 来源优先 `asset.digest`，其次上游 `.sha256` 旁路文件；两者都没有 → **拒绝同步**；下完还要过 `MZ` 头 + 体积下限（挡住 HTML 错误页） |
| 落盘 | 先写 `bin/miraihub.exe.new` 再 rename；`bin/manifest.json` 记 version/tag/sha256/asset/syncedAt/source |
| 提交 | 有变化就 `chore(bin): 同步 MiraiHub 二进制 <ver>` 提交并 push；失败当天开一条 Issue |

生效链路：上游发版 → Actions 提交新 commit → Magpie 插件自动更新拉到该 commit →
下次拉起网关用的就是 `bin/miraihub.exe`（新版本）。想立刻拿到，手动跑一次：

```sh
# 云端：Actions → 二进制同步 → Run workflow（可勾 force）
# 本机：强制刷新安装副本
cd ~/.config/magpie/plugins
magpie-bun remove magpie-miraihub-bridge
magpie-bun add --ignore-scripts "github:520042/magpie-miraihub-bridge#main"
magpie plugin off github:520042/magpie-miraihub-bridge && magpie plugin on github:520042/magpie-miraihub-bridge
```

MiraiHub 的数据目录在 Windows 是 `%LOCALAPPDATA%\WorkBuddy2API`（见上游 `desktop/common.py`），
**跟 exe 放在哪无关**，所以从「自己下的 exe」切到「插件 `bin/` 里的 exe」不会丢账号和配置。

本地自检（只读，不下载）：

```sh
node tools/sync-binary.mjs --check --platform windows-amd64   # 有新版 → exit 20
```

## 源码模式（插件代搭，Linux 首选之一）

上游只发 Windows exe / Android apk，没有 Linux 桌面二进制。想在 Linux（或想改代码）上跑，
把插件选项 `sourceMode` 设为 `"auto"`，插件会自己完成：

| 步 | 做什么 | 什么时候重做 |
|---|---|---|
| 1 | `git clone --depth 1 --branch <sourceRef>` 到 `<magpie 配置>/miraihub-bridge/src` | 首次；之后每次 `fetch + reset --hard FETCH_HEAD` 跟上游 |
| 2 | `<…>/venv` 建虚拟环境（用 `pythonPath` 或 PATH 里的 python3/python） | 首次 |
| 3 | `venv/pip install -r requirements.txt` | `requirements.txt` 的 sha256 变了才重装 |
| 4 | `npm install` + `npm run build`（`admin/ui` → `admin/ui/dist`） | `admin/ui/dist/index.html` 缺失，或上游改动了 `admin/ui/` 才构建 |
| 5 | 生成 `src/.env`：随机 `ADMIN_PASSWORD`（只在首次生成并打一行日志）、48 hex 的 `ADMIN_JWT_SECRET`、`ADMIN_HOST/ADMIN_PORT` 跟随选项 | 缺失时补；已有口令不会被改 |

启动命令是 `venv/python main.py --serve --host 127.0.0.1 --port <port>`——**`--serve` 必须带**：
`main.py` 不带参数时是「后台拉起 worker 后命令返回」，插件会以为子进程死了。停止时先
`main.py --stop` 让它排空在途请求，超时才按进程树 kill。

首次搭建 5–15 分钟（clone + pip + npm）。这期间钩子返回的是「正在搭建，进度见 gateway.log」，
不会把 Magpie 的请求吊死；搭好会自动拉起，不用手动重载。

数据目录：检测到桌面版数据目录（Windows `%LOCALAPPDATA%\WorkBuddy2API`、macOS
`~/Library/Application Support/MiraiHub`、Linux `~/.local/share/miraihub`）就通过
`WORKBUDDY_DESKTOP_DATA` 指过去，**账号不用迁移**；都没有则用 `<src>/data`。

前置依赖：`git`、Python 3、Node 20.19+（`buildUi:"never"` 时可不装 Node，但要自己构建前端）。
国内网络可把 `pipIndex` 设成 `https://mirrors.aliyun.com/pypi/simple/`。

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
| `sourceMode` | `"off"` | `"auto"` = 插件自己 clone/pip/构建/启动（见上一节）；`"off"` = 走 `bin/`/`binaryPath`/`repoPath` |
| `sourceRef` | `"main"` | 源码模式跟踪的分支/标签 |
| `sourceRepo` | `""` | 换源（默认 `https://github.com/xiaofan6ya/MiraiHub.git`） |
| `pipIndex` | `""` | pip 源，国内可填 `https://mirrors.aliyun.com/pypi/simple/` |
| `buildUi` | `"auto"` | `auto` = 缺 `admin/ui/dist/index.html` 或上游改了 `admin/ui/` 才构建；`never` = 完全不构建（自己 `npm run build`，否则 `/admin` 404） |

## 数据目录

`<magpie 配置>/miraihub-bridge/`：`service.lock`（pid）、`gateway.log`（子进程输出）。
不改 MiraiHub 自己的配置与数据库。

## 测试

```sh
node --test tools/*.test.mjs
# hooks.test.mjs       — 端点解析 / 窗口映射 / 钩子（自带假 MiraiHub）
# managed.test.mjs     — 找启动方式 / spawn / 就绪 / 关闭
# page.test.mjs        — 侧栏页与 service 跳转
# sync-binary.test.mjs — 版本比较 / 资产匹配 / sha 解析 / EXE 头校验
```

## 已知限制

- 不替代 MiraiHub 的账号池与风控；账号、签到、模型规则都在 MiraiHub `/admin`。
- 若 MiraiHub 改了 `/v1/balance` 或 `/v1/models` 的字段，需要同步改 `index.mjs` 的映射函数。
- 上游只发 Windows 桌面包（`windows-x64.exe`）与 Android apk，没有 Linux/macOS 桌面二进制 → `bin/` 只同步 `windows-amd64`；其它平台请自备 `binaryPath` 或用 `repoPath` + python。
- 每次同步给 git 历史增加约 50MB（exe 直接入库，不用 LFS——LFS 指针文件会让 `bun add github:...` 拿不到真二进制）。
- 因为仓库里带着这 50MB，**首次安装/重装插件会比较慢**（本机实测 `bun add github:...#main` 702 秒）；Magpie 的自动更新同样受此影响。
- 插件更新到含新二进制的 commit 后才生效；Magpie 的自动更新有检查周期，急用就手动 `bun remove/add` + `plugin off/on`。
- 源码模式是**重操作**：首次 clone + pip + npm 构建约 5–15 分钟，依赖 git / Python 3 / Node 20.19+；国内网络建议配 `pipIndex` 与 npm 镜像，否则容易卡在依赖下载。
- 源码模式每次 `ensure` 会 `fetch + reset --hard` 跟随 `sourceRef`：想钉住版本就把 `sourceRef` 改成 tag；不想被自动更新就别开 `sourceMode`。
- 源码模式的数据默认在 `<src>/data`，只有检测到桌面版数据目录时才会复用（`WORKBUDDY_DESKTOP_DATA`）；从 exe 切源码模式前先确认账号在哪个目录。

MIT License.
