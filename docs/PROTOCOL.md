# Capy 协议笔记（2026-12-19 实测）

本文件记录 Capy（capy.ai）广告赞助模型的调用链路、复现命令和踩过的坑。
插件实现见 `index.mjs` + `lib/`。

## 一句话

Capy **不是 chat 接口，是 agent 线程协议**。一次「对话」= 在一条线程（jam）里发一条
消息 + 轮询事件流。要免费跑模型，走的是这样一条链：

```
Clerk __client cookie ──▶ 60s JWT ──▶ /app/* REST
                        └─▶ 注册设备 ──▶ 设备隧道（只为自举模板线程）
                                       └─▶ 子线程（side thread）──▶ 云端推理
```

子线程**不走设备在线校验** —— 这是整件事能脱离桌面端的原因
（结论来自 `haohaomin/capy2api-go` 的 `internal/capy/sidethread.go` 头注释）。

## 1. 登录（纯 HTTP，不需要浏览器）

Clerk FAPI v1：

```bash
# 1) 匿名 client，拿 __client cookie
curl -s -c jar -H 'origin: https://capy.ai' \
  'https://clerk.capy.ai/v1/client?_clerk_api_version=2026-08-20&_clerk_js_version=6.43.0'

# 2) 提交邮箱 —— 必须 form-urlencoded！
curl -s -b jar -c jar -H 'origin: https://capy.ai' \
  'https://clerk.capy.ai/v1/client/sign_ins?_clerk_js_version=6.43.0' \
  --data-urlencode 'identifier=you@example.com'

# 3) 密码（strategy 必填）
curl -s -b jar -c jar -H 'origin: https://capy.ai' \
  'https://clerk.capy.ai/v1/client/sign_ins/sia_xxx/attempt_first_factor?_clerk_js_version=6.43.0' \
  --data-urlencode 'strategy=password' --data-urlencode 'password=***'

# 4) 确认会话 active
curl -s -b jar -H 'origin: https://capy.ai' \
  'https://clerk.capy.ai/v1/client?_clerk_api_version=2026-08-20&_clerk_js_version=6.43.0'
```

坑：

- **JSON body 会静默失败**：返回 200，但 `status` 还是 `needs_identifier`，`identifier` 是
  `null` —— 参数被丢掉，不报错。
- `_clerk_api_version` 不能出现在 `sign_ins` 上（422 `form_param_unknown`）。
- `attempt_first_factor` 不带 `strategy=password` → 422 `strategy must be included`。

## 2. 换票与 /app/*

```
POST https://clerk.capy.ai/v1/client/sessions/{sid}/tokens   → { jwt }   # 只有 60 秒
```

之后每次请求：

```
authorization: Bearer <jwt>
x-capy-org: org_xxx
x-capy-client-features: message-edit,visual,ads-models
x-capy-client-surface: web
x-capy-client-timezone: Asia/Shanghai
origin/referer: https://capy.ai/
```

常用端点：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/app/me` | 用户 + `preferences.preferredOrgId` |
| GET | `/app/organizations` | 组织（workspace）列表 |
| GET | `/app/models?orgId=` | 模型目录（70 个，其中 3 个零消耗） |
| POST | `/app/devices/enroll` | 注册设备，返回 `capyd_` 令牌 |
| GET | `/app/orgs/{org}/jams?limit=50` | 线程列表 |
| POST | `/app/orgs/{org}/jams` | 建设备线程（需要设备在线） |
| POST | `/app/orgs/{org}/jams/{jam}/side-threads` | 派生**子线程**（不需要设备在线） |
| POST | `/app/orgs/{org}/jams/{jam}` | 发消息 |
| GET | `/app/orgs/{org}/jams/{jam}/events` | 事件流（轮询） |
| POST | `/app/orgs/{org}/jams/{jam}/interrupt` | 打断 |

## 3. 免费模型 = 3 个

判据：`auth == "capy"` 且非 `byok`、`route.kind == "capy"`、未锁、`pricing` 的
`input/output/cacheRead` 全为 0。

| 模型 | 类型 | context / output |
| --- | --- | --- |
| `deepseek/deepseek-v4.1-flash-ads` | 广告赞助（`ads: true`） | 1M / 64K |
| `zai/glm-5.3-flash-ads` | 广告赞助（`ads: true`） | 1M / 64K |
| `particle/particle-1` | 纯免费（`ads: null`） | 1M / 128K |

> 上游实际路由（事件里的 `providerModel`）：
> deepseek → `@cf/deepseek-ai/deepseek-v4.1-flash-1017`，
> glm → `@cf/zai-org/glm-5.3-flash`，particle → `particle-ai/particle-1`。

## 4. 设备注册的坑：只能报 `arm64`

`POST /app/devices/enroll` 的 `os/arch` 是要过校验的，**x64 一律 400 空 body**：

```
darwin/x64 400   darwin/arm64 200
linux/x64  400   linux/arm64  200
win32/x64  400   win32/arm64  200
```

报 `arm64` 对行为没有影响（设备只是一张身份卡，不真跑推理）。body：

```json
{ "name": "capy-magpie", "hostname": "vps", "os": "linux", "arch": "arm64",
  "heldOrgIds": [], "deviceIds": [] }
```

## 5. 设备隧道（只为自举模板线程）

```
wss://device-tunnel-production.cloud.capy.ai/tunnel
authorization: Bearer capyd_xxx        origin: https://capy.ai
```

- 控制帧是 JSON 文本（`hello` / `session-config` / `ping` / `open` / `close` / `response`），
  数据帧是 `4 字节大端 streamId + body`。
- 握手：`hello(contractVersion:2, deviceId, workspaces…)` → `session-config` →
  `workspaces-changed` → `ready`。
- 云端下发的 invoke（读文件/跑命令）一律回 `kind: failure` —— 纯文本策略，
  云端 agent 不可能在本机执行任何东西。
- 模板线程建完就可以断开隧道；子线程照常跑。

## 6. 回合：发消息 → 轮询事件

`POST /app/orgs/{org}/jams/{jam}/side-threads` 建子线程，然后
`POST .../jams/{jam}` 发消息（`delivery: interrupt` 立即开跑），再轮询
`GET .../jams/{jam}/events`。

取正文的规则（错一条就是空回复或重复计费）：

1. 只认 `kind == "assistant" && state == "committed"` 的事件；
2. `thinking` 块永远不进正文（进 `reasoning_content`）；
3. usage：输入/缓存取**最后一步**快照，输出**跨步累加**；
4. 正文取最后一条 `message_user` 的 `args.text`，没有才回退到最后的 `text` 块。

实测一次回合：4.2–6.3 秒，`inputTokens≈21.7k`（prompt cache 命中 21.5k）。

## 6.5 地区限制（2026-12-19 实测）

`deepseek/deepseek-v4.1-flash-ads` 与 `zai/glm-5.3-flash-ads` 是广告赞助模型，
**只有美国、加拿大、英国、澳大利亚、新西兰、爱尔兰的出口 IP 能用**。其它地区
（实测香港机房、乌克兰代理都不行）发消息后会拿到一段被当成正文的拒绝文：

```
The free version of this model, supported by ads, is available only in these countries:
United States, Canada, United Kingdom, Australia, New Zealand, and Ireland.
Pick the paid version of the same model, or pick another model
```

`particle/particle-1` 无此限制（`ads: null`），任何出口都能用。

实测：同一账号从美国出口（IPv6, Oracle San Jose）跑 3 个模型都正常；从香港机房直连
只有 particle 能跑、两个 ads 模型被拒。所以给账号挂一个允许地区的出口即可
（插件支持 `邮箱:密码|http://user:pass@host:port`）。

## 7. 现有实现（学习资料）

- [`haohaomin/capy2api-go`](https://github.com/haohaomin/capy2api-go) — Go，完整网关（OpenAI /
  Anthropic / Responses + 面板 + 设备守护进程）。协议最全的一份。
- [`ThedoRap/free-riding-agent`](https://github.com/ThedoRap/free-riding-agent) — `gateway/capy*.js`
  是上面那份的 JS 移植，本插件的 `lib/capy.mjs` / `lib/chat.mjs` / `lib/device.mjs` 由它改写而来。
- [`miludeerforest/Capy2API`](https://github.com/miludeerforest/Capy2API) — Clerk cookie → JWT 的另一种写法。

## 8. 桌面端（可选）

`https://capy.ai/download/linux/x64/targz` → `capy-0.12.1-x64`（Electron）。装了也能用，
但本插件不需要它：登录、设备注册、推理全走 HTTP/WS。桌面端唯一多给的是
「本机执行工具」的能力，而这恰恰是我们不要的（纯文本策略）。
