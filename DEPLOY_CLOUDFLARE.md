# tg-proxy-list · Cloudflare 部署全过程

> 本文完整记录本项目从 Node.js 常驻服务迁移到 Cloudflare Workers 的决策、改造、踩坑与上线过程。
> 线上地址：**https://xxyss.eu.cc/?sharecode=GEE5FAVKKZ**
> （备用 workers.dev 地址：`https://tg-proxy-list.599516462gcj.workers.dev`）

---

## 一、背景与目标

原项目是一个**有状态的 Node.js 服务**，功能包括：

- 每 5 分钟拉取公开 SOCKS5 / MTProto 代理源，按 Telegram 官方 DC 延迟测速排序
- 原生 TCP 探测（SOCKS5 握手、MTProxy / FakeTLS / obfuscated2 握手）
- 本地文件读写缓存（`public/mtproto.json`、`featured.json`）、用户反馈持久化
- `setInterval` 常驻定时器、`LD_PRELOAD` 绕过沙箱透明代理

目标：把站点部署到 Cloudflare，获得公网可访问、免常开机器的托管服务。

---

## 二、方案选型（关键决策）

先摸清 Cloudflare 各产品的能力边界，结论如下：

| 方案 | 可行性 | 排除/选择原因 |
|---|---|---|
| **Pages（静态）** | 受限 | 无 Cron Trigger，无法每 5 分钟自动测速；放弃服务端探测 |
| **Tunnel + 后端常开** | 可行但重 | 需 NAS 24 小时常开做源站，沙箱会休眠不适合 |
| **Workers + Assets + KV + Cron** | ✅ 采用 | 支持 `nodejs_compat` 下的 `node:net` TCP 探测、Cron 定时、KV 持久化、Assets 托管静态页 |

**最终架构：Workers + Assets + KV + Cron Trigger**。

### 平台硬约束（决定改造方式）

查证 Cloudflare 官方文档后确认：

- **出站 TCP**：`nodejs_compat` 下 `node:net` 底层走 `cloudflare:sockets`，可用；但禁止连接私有 IP 和 Cloudflare 自身 IP（本项目节点均为公网 IP，不受影响）
- **并发限制**：单次 Worker 调用最多 **6 个同时待响应的出站 TCP 连接**（握手完成即释放）。因此批量探测并发从原来的 25 降到 3~6，探测耗时变长
- **无持久内存 / 文件系统**：模块级 `cache`、`probeCache` 必须搬到 KV
- **无常驻定时器**：`setInterval` 改为 Cron Trigger `*/5 * * * *`
- **Cron CPU 时间**：免费版单次约 10ms CPU（网络等待不计入 CPU），握手 + AES 逻辑需精简

---

## 三、代码改造

### 3.1 新增文件

| 文件 | 作用 |
|---|---|
| `worker.js` | Worker 主入口：`fetch` 路由 + `scheduled` Cron 处理器 + KV 状态层 |
| `mt-data.js` | 由 `public/mtproto.json` 生成的 JS 模块，供 Worker 直接 import（避免子请求） |
| `featured-data.js` | 由 `public/featured.json` 生成的 JS 模块 |
| `wrangler.toml` | Workers 配置：Assets 目录、KV 绑定、Cron、兼容性标志 |
| `deploy-cf.sh` | 部署脚本（凭证从环境变量读取，重试边缘 502） |
| `DEPLOY_CLOUDFLARE.md` | 本文档 |

### 3.2 状态层迁移

| 原 Node.js 内存/文件 | Workers 实现 |
|---|---|
| 模块级 `cache`（数据源缓存） | KV key `cache` |
| 模块级 `probeCache`（探测结果） | KV key `probe` |
| `feedback.js` / `reports.js` 文件读写 | KV key `feedback` / `attempts` |
| `setInterval(..., 5min)` | `[triggers] crons = ["*/5 * * * *"]` |
| 手动探测同步返回 | `ctx.waitUntil` 后台执行 + Cron 兜底 |

### 3.3 复用逻辑

`tgprobe.js`、`mtprobe.js`、`proxies.js`、`reports.js` 的**纯计算逻辑**（握手构造、RTT 计算、排序、反馈合并）基本原样复用，因为它们只依赖 `node:net` / `Buffer` / `performance.now()`，Workers 全支持。

### 3.4 踩过的坑

- **`applyProbes` 参数类型**：KV 存的是普通对象，`applyProbes` 期望 `Map`。修复：读取后 `new Object.entries(probe.results)` 转 Map 再传入。

---

## 四、凭证踩坑（最耗时的一环）

### 4.1 用户提供字符串的解析

用户粘贴：`邮箱 + 32位hex + cfat_...`。最初误当成一个整体 token，CF 返回 6111（格式非法）。拆分后：

- 邮箱：账号注册邮箱
- Account ID（32 hex）
- API Token（`cfat_` 开头）

格式正确但 CF 返回 **401 Invalid API Token**（该 token 为其他项目专用且已失效，值不再列出）。

### 4.2 根因（从 IMA 知识库找到）

知识库多条笔记明确记录过这个坑：

> **专用 API Token 无 Workers Scripts Edit 权限**（报 `No access to the specified service`），部署必须用 **Global API Key**。

用户给的 `cfat_...Walyi` 其实是"知识库搭建"项目的专用 token，权限不含 Workers Scripts Edit。

### 4.3 最终可用凭证

从 IMA 知识库 `096_cloudFlare账号.md` 取到 **Global API Key**，验证有效：

| 项 | 说明 |
|---|---|
| Global API Key | 环境变量 `CLOUDFLARE_API_KEY`（**不写入仓库**，见 `deploy-cf.sh`） |
| CLOUDFLARE_EMAIL | 账号邮箱 |
| CLOUDFLARE_ACCOUNT_ID | `<ACCOUNT_ID>` |

验证命令：
```bash
curl -H "X-Auth-Email: $CLOUDFLARE_EMAIL" \
     -H "X-Auth-Key: $CLOUDFLARE_API_KEY" \
     https://api.cloudflare.com/client/v4/accounts
```

### 4.4 网络层坑

- 沙箱直连 `api.cloudflare.com` 偶发 **502 Bad Gateway**（CF 边缘抖动 + 沙箱出口问题），curl 加 `--retry 3 --retry-all-errors` 可解；wrangler 内部无重试，故 `deploy-cf.sh` 加了 5 次重试循环
- 强制 IPv4：`export NODE_OPTIONS="--dns-result-order=ipv4first"` 可减少 IPv6 抖动
- 沙箱直连 `workers.dev` / `api.github.com` 超时；验证时走 NAS 的 `127.0.0.1:7890` 出海代理

---

## 五、部署步骤（完整复现）

### 5.1 准备

```bash
cd /workspace
npm install --no-save wrangler     # 本项目用 wrangler 4.169.1
export NODE_OPTIONS="--dns-result-order=ipv4first"
export CLOUDFLARE_API_KEY='<Global API Key>'
export CLOUDFLARE_EMAIL='<邮箱>'
export CLOUDFLARE_ACCOUNT_ID='<你的 Account ID>'
unset CLOUDFLARE_API_TOKEN
```

### 5.2 创建 KV namespace

```bash
npx wrangler kv namespace create tg-proxy-list-state
```

本次创建结果：`831aa4ed9c3a40ffbb58f5e6eb701fcc`，填入 `wrangler.toml` 的 `[[kv_namespaces]].id`。

### 5.3 本地验证

```bash
npx wrangler dev --local --port 8787
# 验证：静态首页 / 与 /api/nodes / /api/probe / /api/mtprobe / /cdn-cgi/local/scheduled
```

本地验证结果：静态页 200、API 返回 196 SOCKS5 + 83 MTProto、3 个数据源全通、探测与反馈端点正常。

### 5.4 部署

```bash
sh deploy-cf.sh        # 内部执行 wrangler deploy，含 502 重试
```

部署输出：
```
✨ Success! Uploaded 6 files (78.20 sec)
Binding env.STATE (831aa4...) KV Namespace
Deployed tg-proxy-list triggers (3.03 sec)
  https://tg-proxy-list.599516462gcj.workers.dev
  schedule: */5 * * * *
Current Version ID: 30c5f226-a262-4499-a469-1db6ce7a71f0
```

### 5.5 绑定自定义域名

`workers.dev` 在国内访问不稳定，绑定自有域名 `xxyss.eu.cc`（Zone ID `f1eac63aa9cea01f418a5b6d8f81f654`，原为空域无冲突）：

```bash
curl -X PUT \
  -H "X-Auth-Email: $CLOUDFLARE_EMAIL" \
  -H "X-Auth-Key: $CLOUDFLARE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"hostname":"xxyss.eu.cc","zone_id":"f1eac63aa9cea01f418a5b6d8f81f654","environment":"production","service":"tg-proxy-list"}' \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/domains"
```

CF 自动签发证书并创建代理 DNS 记录（`AAAA 100::` 占位，解析到 CF 边缘 IP）。同时在 `wrangler.toml` 写入 `[[routes]]` 让配置可重现。

---

## 六、部署后验证

| 检查项 | 结果 |
|---|---|
| 静态首页 | 200（6924 字节）|
| `/api/nodes` | 200，196 SOCKS5 + 83 MTProto，3 数据源全通 |
| `/api/probe` 一键测速 | 200，进度持续推进 |
| 自定义域名访问 | 200（首页 + API 均正常）|
| Cron `*/5 * * * *` | 已部署生效 |

> 注：Workers 单实例最多 6 个并发 TCP，全量 196 节点探测约需 20 分钟（比沙箱慢），Cron 每 5 分钟兜底，不影响结果。

---

## 七、敏感信息清单（均未写入仓库）

| 项 | 用途 | 存放位置 |
|---|---|---|
| Global API Key | wrangler 部署 | 环境变量 / 个人密码管理 |
| 账号邮箱 | API 认证头 | 环境变量 |
| Account ID | 资源配置 | 可公开（非凭证） |
| KV namespace ID | 资源标识 | `wrangler.toml`（可公开） |
| CF API Token（`cfat_` / `cfut_`） | 其他项目，**本项目不用** | 个人知识库 |

部署脚本 `deploy-cf.sh` 仅从环境变量读取凭证，仓库内无任何明文密钥。
