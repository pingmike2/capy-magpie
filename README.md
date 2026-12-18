# Capy Magpie

**magpie / OpenCode 插件：把 [Capy](https://capy.ai) 的 3 个零消耗模型接进来，零额度。**

装上之后 agent 里多一个 provider `capy`，模型写 `capy/deepseek/deepseek-v4.1-flash-ads` 即可。
不用装 Capy 桌面端，不用 cloud 机器，不花账号额度 —— 走的是广告赞助的 **子线程（side thread）** 通道。

> 上游是 Capy 自己的 agent 线程协议（不是 OpenAI 接口）。协议逆向细节、复现命令和踩过的坑
> 全在 [`docs/PROTOCOL.md`](docs/PROTOCOL.md)。

## 免费模型

| 模型 | 类型 | context / output |
| --- | --- | --- |
| `capy/deepseek/deepseek-v4.1-flash-ads` | 广告赞助 | 1M / 64K |
| `capy/zai/glm-5.3-flash-ads` | 广告赞助 | 1M / 64K |
| `capy/particle/particle-1` | 纯免费（无广告） | 1M / 128K |

判据很严：`auth=capy` 且 `pricing.input/output/cacheRead` 全为 0 —— 少一条就会把付费模型
当免费的暴露出去，调用时直接扣账号额度。模型表在登录后会按这个判据实时拉一遍。

## 装

**magpie（app）**：Plugins → Add a plugin → 粘贴仓库地址：

```sh
github:pingmike2/capy-magpie
```

或者终端：

```sh
magpie plugin add github:pingmike2/capy-magpie
magpie plugin login capy       # 粘 邮箱:密码 或 __client cookie
magpie provider test capy      # ✓ chat
```

装的时候 magpie 会顺带跑 `npm install`（可选依赖 `ws`）。**Bun 下不需要 ws**：插件自带
兼容层，直连 WebSocket。

**OpenCode**：把它加进 `opencode.json` 的 `plugin`：

```json
{ "plugin": { "capy": "github:pingmike2/capy-magpie" } }
```

## 登录

一个输入框，两种写法都吃：

```
you@example.com:你的密码                        # 邮箱 + 密码，插件走 Clerk FAPI 自己登
__client=eyJhbGciOi...                          # 或者直接粘浏览器里的 Clerk __client cookie
you@example.com:你的密码|http://u:p@host:port   # 末尾加 |出口代理（见下「地区限制」）
```

**两个广告模型有地区限制**：只有 US / CA / UK / AU / NZ / IE 的出口 IP 能用，
其它地区直连会拿到一句 "The free version of this model, supported by ads, is available
only in these countries…"。这时给凭据加上 `|http://user:pass@host:port`（或 socks5://），
插件会把所有 Capy 请求走那个出口；`particle/particle-1` 不受限制，不需要代理。
出口代理支持 `http://` 和 `socks5://` 两种（Bun 的 fetch 不认 socks5，插件里带了个
本机 CONNECT 桥把它翻译成 Http 代理）。插件会认这句拒绝，按 `403 region_restricted` 报错，
而不是把它当成模型正文。

**这不是「没看广告」**：Capy 没有「看完广告解锁」的接口（桌面端 `app.asar` 里只有 admin 侧的
`/admin/orgs/:orgId/sponsored-allowances`，用户侧没有 impression/reward 端点；`capy2api-go`
里也只带一个 `ads-models` 客户端能力位）。广告是 App 里展示给用户的，服务端只按**请求出口 IP**
判断能不能用广告模型 —— 所以改文档、加 `x-forwarded-for`/`cf-ipcountry` 之类的头都绕不过
（实测无效），只能换出口。

登录成功后插件会顺手做完剩下的三件事，并把它们一起存进这个账号的档案里：

1. 用 Clerk 会话换 60 秒 JWT，读账号的 org（workspace）；
2. 通过 `/app/devices/enroll` **纯 HTTP 注册一台设备**（`capyd_` 令牌）；
3. 连一次设备隧道，建一条 **设备线程** 当模板，然后立刻断开。

第 3 步只在账号里一条设备线程都没有时做一次（之后复用）。它建的线程只有一个用途：
给后面的子线程当挂载点 —— 子线程本身不需要设备在线。

## 它做了什么

- **接管 fetch**：`loader().fetch` 直接把 OpenAI 形状的 `/chat/completions` 请求翻译成
  「发消息 + 轮询事件流」，再翻回标准响应（非流式 / 流式都支持，流式是整段吐出）。
- **纯文本策略**：设备隧道上云端下发的 `read/write/bash/apply_patch` 一律回「不可用」。
  云端 agent 不会在你这台机器上读文件、跑命令 —— 工具调用是客户端的活。
- **模板自愈**：模板线程被删/过期（404 或「没有可复用的线程」）时，会自动重新自举一次。
- **零额度**：只暴露 pricing 三项全 0 的模型；付费模型根本不出现在列表里。
- **账号命名**：登录成功就校验 `/app/me`，账号行显示你的邮箱。

## 实测（本机 2026-12-19，Linux / Node 22）

| 模型 | 首字/整轮 | usage |
| --- | --- | --- |
| `deepseek/deepseek-v4.1-flash-ads` | 4.2–6.3s | in≈21.7k（cache 命中 21.5k）/ out≈100 |
| `zai/glm-5.3-flash-ads` | 5.4s | in≈21.0k / out=65 |
| `particle/particle-1` | 4.9s | in≈21.9k（cache 19.5k）/ out=113 |

上下文固定吃掉约 21.7k token（Capy 自己会往里灌 agent 系统提示），但这是广告赞助通道，
不花额度；prompt cache 命中率高，实际延迟主要在生成上。

## 注意

- 免费额度是 ads 模型，上游按广告计费；请按 Capy 服务条款自用，别做二次分发。
- 一个账号 = 一条出口。多账号就在 magpie 里多登几个，它自己会轮着用。
- Clerk 密码登录可能要求二次验证（passkey / 邮箱码）；碰到了就改粘 `__client` cookie。

## License

MIT
