// Capy Magpie —— magpie / OpenCode 的 provider 插件。
//
// 把 capy.ai 的 3 个零消耗模型（2 个广告赞助 + 1 个纯免费）接成 magpie 里的
// 一个 provider：capy/deepseek/deepseek-v4.1-flash-ads、capy/zai/glm-5.3-flash-ads、
// capy/particle/particle-1。
//
// 协议细节与踩坑见 docs/PROTOCOL.md。核心链路：
//   Clerk __client cookie ─→ 60s JWT ─→ /app/* REST
//   注册设备 → 设备隧道（自举模板线程）→ 子线程 → 发消息 → 轮询 /events

import { PROVIDER_ID, DEFAULT_MODEL, fallbackModels, fetchModels } from "./lib/models.mjs"
import { parseCredential, loginWithPassword } from "./lib/login.mjs"
import { createCapySession, capyMe, capyOrganizations } from "./lib/capy.mjs"
import { ensureTemplateJam, findTemplate } from "./lib/bootstrap.mjs"
import { callCapyChat } from "./lib/chat.mjs"
import { makeFetch } from "./lib/fetch.mjs"

const VERSION = "0.2.4"
const log = (msg) => { if (process.env.CAPY_DEBUG) console.error(`[capy] ${msg}`) }

// ── 账号存档：access 是一段自带版本号的不透明串 ────────────────────────────────
// { c: Cookie, o: orgId, t: templateJam, d: { deviceId, token }, p: 出口代理(可选) }
export function encodeAccount(acc) {
  return "capy1:" + Buffer.from(JSON.stringify(acc)).toString("base64url")
}

export function decodeAccount(access) {
  const raw = String(access || "")
  if (!raw.startsWith("capy1:")) return null
  try {
    const acc = JSON.parse(Buffer.from(raw.slice(6), "base64url").toString("utf8"))
    if (!acc?.c || !acc?.o) return null
    return acc
  } catch {
    return null
  }
}

/** 用刚拿到手的凭据建账号存档：校验 → 找组织 → 自举模板线程。 */
async function buildAccount(rawInput, { signal, prev = null, proxy = "" } = {}) {
  const cred = parseCredential(rawInput)
  if (cred.kind === "empty") throw new Error("请粘贴 Clerk 的 __client cookie，或 邮箱:密码")
  const proxyUrl = String(proxy || cred.proxy || prev?.p || "").trim()
  const fetchFn = makeFetch(proxyUrl)
  let cookie = cred.cookie
  let email = ""
  if (cred.kind === "password") {
    cookie = await loginWithPassword(cred.email, cred.password, { signal })
    email = cred.email
  }
  const session = createCapySession({ cookie, fetchFn })
  const me = await capyMe(session, signal)
  email = email || String(me?.email || "")
  const orgs = await capyOrganizations(session, signal)
  if (!orgs.length) throw new Error("这个 Capy 账号还没有组织（workspace），先在网页端注册/建一个")
  const preferred = String(me?.preferences?.preferredOrgId || "")
  const org = orgs.find((o) => o.id === preferred) || orgs[0]

  const prevDevice = prev && prev.o === org.id ? prev.d : null
  let template = ""
  let device = prevDevice
  try {
    template = await findTemplate(session, org.id)
  } catch { /* 后面统一自举 */ }
  if (!template) {
    const boot = await ensureTemplateJam({ session, org: org.id, device: prevDevice, log })
    template = boot.templateJam
    device = boot.device
  }
  if (!template) throw new Error("没能建出模板线程（Capy 那边拒绝了建设备线程）")
  return { c: cookie, o: org.id, t: template, d: device, p: proxyUrl }
}

// ── 凭据方法：一个输入框，cookie 或 邮箱:密码 都吃 ─────────────────────────────
const credentialMethod = {
  type: "api",
  label: "Capy 账号（邮箱:密码 或 __client cookie，末尾可 |出口代理）",
  // ★ magpie 对 type:"api" 的方法：没有 prompts 时，用户输入只会作为 `key` 传给宿主，
  //   而 authorize(inputs) 收到的 inputs 是空对象 {}（2026-12-19 实测，CLI 与 Web 都一样）。
  //   加一个 password prompt 后宿主改成先问这一项、把答案放进 inputs.credential，
  //   用户输入这才到得了 authorize()。（prompts 里的 key 就是 inputs 的字段名）
  prompts: [
    {
      type: "password",
      key: "credential",
      message: "Capy 凭据：邮箱:密码[|出口代理] 或 __client=eyJhbG…",
      placeholder: "邮箱:密码[|出口代理]  或  __client=eyJhbG…",
      required: true,
    },
  ],
  placeholder: "邮箱:密码[|出口代理]  或  __client=eyJhbG…",
  async authorize(inputs, { signal } = {}) {
    const raw = typeof inputs === "string"
      ? inputs
      : inputs?.credential ?? inputs?.key ?? inputs?.value ?? inputs?.access ?? ""
    try {
      const acc = await buildAccount(raw, { signal })
      const session = createCapySession({ cookie: acc.c, fetchFn: makeFetch(acc.p) })
      const me = await capyMe(session, signal)
      return {
        type: "success",
        access: encodeAccount(acc),
        refresh: encodeAccount(acc),
        accountId: String(me?.email || "capy account"),
        email: String(me?.email || ""),
        orgId: acc.o,
      }
    } catch (err) {
      return { type: "failed", error: `Capy 登录失败：${err?.message || err}` }
    }
  },
}

function stripProviderPrefix(model) {
  const s = String(model || "").trim()
  return s.replace(/^capy\//i, "")
}

export const CapyPlugin = async () => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER_ID] ??= {
      name: "Capy (free ads models)",
      npm: "@ai-sdk/openai-compatible",
      api: "https://api.capy.ai/v1",
      models: fallbackModels(),
    }
  },

  auth: {
    provider: PROVIDER_ID,
    icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+CiAgPCEtLSBUaGUgY2FweSBoZWFkIG1hcmsgKGJyYW5kIHBhaXIsIHBhY2thZ2VzL3dlYi9zcmMvYXNzZXRzL2JyYW5kL2NhcHktbWFyay50c3gpLgogICAgICAgT25lIGZpbGUsIGJvdGggdGhlbWVzOiBsaW5rLWxldmVsIG1lZGlhIHF1ZXJpZXMgb24gcmVsPWljb24gYXJlIGlnbm9yZWQgYnkKICAgICAgIENocm9tZSwgYnV0IGEgbWVkaWEgcXVlcnkgaW5zaWRlIHRoZSBTVkcgaXMgaG9ub3JlZCBldmVyeXdoZXJlIFNWRyBmYXZpY29ucwogICAgICAgcmVuZGVyLiAtLT4KICA8c3R5bGU+CiAgICAjZGFyayB7IGRpc3BsYXk6IG5vbmU7IH0KICAgIEBtZWRpYSAocHJlZmVycy1jb2xvci1zY2hlbWU6IGRhcmspIHsKICAgICAgI2xpZ2h0IHsgZGlzcGxheTogbm9uZTsgfQogICAgICAjZGFyayB7IGRpc3BsYXk6IGlubGluZTsgfQogICAgfQogIDwvc3R5bGU+CiAgPHN2ZyBpZD0ibGlnaHQiIHZpZXdCb3g9IjAgMCA1OCA1OCIgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiBmaWxsPSJub25lIj4KICAgIDxwYXRoIGQ9Ik01My43MzM4IDIwLjI2NTlDNTUuMDMxMSAxNy43NDEyIDU1LjQwNjYgMTQuMTI0NyA1NC41ODczIDExLjgzODhDNTMuNjY1NiA5LjUxODgyIDUwLjExNTIgNy4xOTg4MiA0OS42MDMxIDYuODU3NjVDNDguNzE1NSA2LjI3NzY1IDQ3LjY1NzIgNS45NzA1OSA0Ni41NjQ4IDUuOTcwNTlDNDQuODU3OCA1Ljk3MDU5IDQzLjIxOTIgNi43MjExOCA0Mi4wNTg1IDcuNDAzNTNDNDEuMTAyNiA3LjAyODI0IDQwLjAxMDIgNi43ODk0MSAzOC44MTUzIDYuNjE4ODJDMzguNzgxMiA2LjU1MDU5IDM4LjcxMjkgNi40NDgyNCAzOC42Nzg4IDYuMzhDMzUuOTgxOCAxLjY3MTc2IDMyLjcwNDUgMC40MDk0MTIgMzEuNzQ4NyAwLjEzNjQ3MUMzMS4zNzMxIDAuMDM0MTE3NiAzMC45MjkzIDAgMzAuMzgzMSAwSDMwLjIxMjRDMjYuNzk4NiAwIDIzLjkzMDkgMy43MTg4MiAyMi4wODc1IDYuOTZDLTMuMzc5ODUgMTYuMzc2NSAtMC4wNjg0MTI3IDM0LjIyIDAuMzc1Mzg4IDM2LjE5ODhDMC43MTY3NzIgMzcuOTcyOSAxLjQ2NzgyIDM5Ljg0OTQgMi41OTQzOSA0MS42OTE4QzIuNzY1MDggNDEuOTY0NyAyLjkzNTc3IDQyLjIzNzYgMy4xNzQ3NCA0Mi41Nzg4TDMuNDEzNzEgNDIuODg1OUMxMC4zNDM4IDUyLjk4NDcgMjAuMjc4MSA1My43Njk0IDIzLjE3OTkgNTMuNzY5NEMyMy43NjAzIDUzLjc2OTQgMjQuMTAxNiA1My43Njk0IDI0LjEwMTYgNTMuNzY5NEMyOS42NjYyIDUzLjQ2MjQgMzQuMjQwOCA1Mi42NDM1IDM5Ljc3MTIgNDkuNDM2NUM0Ny43NTk2IDQ0Ljc5NjUgNTIuNjc1NSAzOS4wOTg4IDU0LjQxNjYgMzIuNTQ4MkM1NS44MTYzIDI3LjE5MTggNTQuNjU1NiAyMi42ODgyIDUzLjc2OCAyMC4yNjU5SDUzLjczMzhaIiBmaWxsPSJibGFjayIgLz4KICAgIDxwYXRoIGQ9Ik00Ny4xNzk1IDE3LjQ2ODJDNDcuMTc5NSAxNy40NjgyIDU1LjY4IDMyLjE3MjkgMzUuMjMxIDQ0LjExNDFDMjguODgxMyA0Ny43OTg4IDIzLjM4NSA0OC44NTY0IDE4LjgxMDQgNDguMzc4OEMxMy4zMTQxIDQ3Ljc5ODggOS4xODMzNyA0NS4wMDExIDYuNTg4ODUgNDEuNzk0MUM1LjA4Njc1IDM5Ljk1MTcgNC4wOTY3NCAzNy45NzI5IDMuNjUyOTQgMzYuMjMyOUMzLjU4NDY2IDM1Ljk5NDEgMy41NTA1MiAzNS43ODk0IDMuNTE2MzggMzUuNTg0N0MzLjUxNjM4IDM1LjU4NDcgLTEuMzY1NDIgMTguNTI1OSAyNC4zNDA5IDkuNTg3MDNDMjQuMzQwOSA5LjU4NzAzIDI3LjYxODIgMy4yMDcwMyAzMC4yNDY4IDMuMjA3MDNDMzAuNjIyMyAzLjIwNzAzIDMwLjk5NzkgMy4zNDM1IDMxLjM3MzQgMy42MTY0NEMzMy4zODc2IDUuMDE1MjcgMzQuNzUzMSA5Ljc1NzYyIDM0Ljc1MzEgOS43NTc2MkMzNC43NTMxIDkuNzU3NjIgMzkuNzAzMiA5LjI3OTk3IDQyLjMzMTggMTEuMTU2NEM0Mi4zMzE4IDExLjE1NjQgNDIuODc4MSAxMC43MTI5IDQzLjYyOTEgMTAuMjM1M0M0NC43ODk4IDkuNTUyOTEgNDYuNDYyNiA4LjgwMjMyIDQ3LjY5MTYgOS40ODQ2OEM0Ny44MjgxIDkuNTUyOTEgNDcuOTY0NyA5LjY1NTI3IDQ4LjEwMTIgOS43OTE3NEM1MC4xMTU0IDExLjYzNDEgNDguNDQyNiAxNi4wMDExIDQ3LjE3OTUgMTcuNTAyM1YxNy40NjgyWiIgZmlsbD0id2hpdGUiIC8+CiAgICA8cGF0aCBkPSJNMzguMDMwMyAyMC4zNjgyQzM3LjE3NjggMjAuMTk3NiAzNi4zMjMzIDIwLjA5NTIgMzUuNTA0IDIwLjA5NTJDMzAuNDg1NiAyMC4wOTUyIDI4LjE2NDIgMjMuMjM0IDI4LjA5NTkgMjMuMzcwNUMyNy41NDk3IDI0LjEyMTEgMjcuNzIwNCAyNS4xNzg3IDI4LjQzNzMgMjUuNzU4N0MyOC45MTUzIDI2LjEzNCAyOS40NjE1IDI2LjEzNCAyOS40NjE1IDI2LjEzNEMyOS45NzM2IDI2LjEzNCAzMC40ODU2IDI1Ljg5NTIgMzAuODI3IDI1LjQ1MTdDMzAuOTk3NyAyNS4yNDcgMzIuMzk3NCAyMy41NzUyIDM1LjUzODEgMjMuNTc1MkMzNi4wODQ0IDIzLjU3NTIgMzYuNjk4OCAyMy42NDM1IDM3LjY4ODkgMjMuODE0QzM4LjUwODIgMjMuODE0IDM5LjIyNTEgMjMuMjM0IDM5LjM2MTcgMjIuNDE1MkMzOS41MzIzIDIxLjQ1OTkgMzguOTUyIDIwLjU3MjkgMzguMDMwMyAyMC4zNjgyWiIgZmlsbD0iYmxhY2siIC8+CiAgICA8cGF0aCBkPSJNMjEuNzgwNCAyOC44NjM2QzIxLjc4MDQgMjguODYzNiAyMS41MDczIDI4Ljg2MzYgMjEuMzcwNyAyOC44OTc3QzE4Ljc0MiAyOS41NDYgMTYuMTgxNyAyOS41ODAxIDE1LjAyMDkgMjkuNTgwMUMxMy4zMTQgMjguNjkzIDExLjUzODggMjYuNzE0MiAxMC45NTg1IDI1Ljk2MzZDMTAuNjE3MSAyNS41MjAxIDEwLjEzOTEgMjUuMjgxMiA5LjU5MjkyIDI1LjI4MTJDOS4yMTc0IDI1LjI4MTIgOC44NDE4NyAyNS40MTc3IDguNTM0NjMgMjUuNjU2NUM3Ljc4MzU4IDI2LjIzNjUgNy42NDcwMyAyNy4zMjgzIDguMjI3MzggMjguMDc4OUM4LjIyNzM4IDI4LjA3ODkgMTAuMjA3NCAzMC42NzE4IDEyLjU5NzEgMzIuMDM2NUMxMi4yMjE2IDMzLjY0MDEgMTEuMDk1IDM4LjI0NiAxMC45MjQzIDM5Ljc4MTJDMTAuODU2IDQwLjI1ODkgMTAuOTkyNiA0MC43MDI0IDExLjI5OTggNDEuMDc3N0MxMS41NzMgNDEuNDUzIDExLjk4MjYgNDEuNjU3NyAxMi40MjY0IDQxLjcyNkgxMi42MzEyQzEzLjUxODggNDEuNzI2IDE0LjIzNTggNDEuMDc3NyAxNC4zMzgyIDQwLjE5MDdDMTQuNDc0NyAzOC45OTY1IDE1LjQzMDYgMzQuOTcwNyAxNS43NzIgMzMuMDI2QzE3LjA2OTMgMzMuMDI2IDE5LjUyNzIgMzIuODg5NSAyMi4xOSAzMi4yNzU0QzIzLjExMTggMzIuMDM2NSAyMy42OTIxIDMxLjExNTQgMjMuNDUzMSAzMC4xOTQyQzIzLjI0ODMgMjkuNDA5NSAyMi41NjU1IDI4Ljg2MzYgMjEuNzgwNCAyOC44NjM2WiIgZmlsbD0iYmxhY2siIC8+CiAgPC9zdmc+CiAgPHN2ZyBpZD0iZGFyayIgdmlld0JveD0iMCAwIDYxIDYwIiB3aWR0aD0iNjQiIGhlaWdodD0iNjQiIGZpbGw9Im5vbmUiPgogICAgPHBhdGggZD0iTTU4Ljk0NjEgMjMuMzExQzYwLjEwNzEgMjAuMjAwNyA2MC4yNzI5IDE2LjQyMTQgNTkuMjc3OCAxMy42Nzg5QzU4LjA4MzYgMTAuNzAyMyA1NC42MzM4IDguMjI3NDIgNTMuMjQwNSA3LjI5MDk3QzUxLjg0NzMgNi4zNTQ1MSA1MC4xODg4IDUuODUyODQgNDguNDMwNyA1Ljg1Mjg0QzQ2LjkwNDggNS44NTI4NCA0NS4zNDU3IDYuMjIwNzMgNDMuNzIwMyA2Ljk4OTk2QzQzLjQ1NDkgNi45MjMwNyA0My4yMjI3IDYuODU2MTggNDIuOTU3MyA2Ljc4OTI5QzM5LjkzODcgMi4xMDcwMiAzNi4zODkzIDAuNjY4ODk0IDM0LjkyOTggMC4yMzQxMTFDMzQuMTMzNyAtMi40NTg2OWUtMDYgMzMuMzcwNyAtMC4wMzM0NDczIDMyLjYwNzggLTAuMDMzNDQ3M0MyOC45MjU3IC0wLjAzMzQ0NzMgMjUuNTA5IDIuNDc0OTEgMjIuNDkwNCA3LjM5MTNDLTMuNTgyNDkgMTcuNzI1NyAtMC4wNjYyOTEyIDM3LjI1NzUgMC40MzEyODMgMzkuNDMxNEMwLjgyOTM0MyA0MS41NzE5IDEuNzI0OTggNDMuNzc5MyAzLjA4NTAyIDQ2LjAyMDFDMy4yNTA4NyA0Ni4yODc2IDMuNDQ5OSA0Ni41ODg2IDMuODgxMTMgNDcuMjI0MUMxMS41MTA2IDU4LjQ2MTUgMjIuNTU2OCA1OS4zMzExIDI1Ljc3NDQgNTkuMzMxMUMyNi4zMDUyIDU5LjMzMTEgMjYuNjcwMSA1OS4zMzExIDI2LjkwMjMgNTkuMjk3N0MzMi43NzM2IDU4Ljk5NjcgMzcuNTgzNSA1OC4wOTM2IDQzLjUyMTMgNTQuNjE1NEM1Mi4wNDY0IDQ5LjU5ODcgNTcuMzUzOCA0My4zNDQ1IDU5LjI0NDYgMzYuMDUzNUM2MC42MDQ3IDMwLjg2OTYgNTkuODc0OSAyNi4zMjExIDU4Ljk0NjEgMjMuMzQ0NVYyMy4zMTFaIiBmaWxsPSJ3aGl0ZSIgLz4KICAgIDxwYXRoIGQ9Ik01NS4zOTY2IDIzLjE3NzNDNTYuNjU3MSAyMC43MDIzIDU3LjAyMiAxNy4xOTA2IDU2LjIyNTkgMTQuOTQ5OEM1NS4zMzAyIDEyLjcwOSA1MS44ODA0IDEwLjQwMTMgNTEuMzgyOCAxMC4wNjY5QzUwLjUyMDQgOS40OTgzMyA0OS40OTIgOS4xOTczMyA0OC40MzA1IDkuMTk3MzNDNDYuNzcyIDkuMTk3MzMgNDUuMTc5NyA5LjkzMzExIDQ0LjA1MTkgMTAuNjAyQzQzLjEyMzEgMTAuMjY3NiA0Mi4wNjE2IDEwIDQwLjkwMDYgOS44MzI3OEM0MC44Njc0IDkuNzY1ODkgNDAuODAxMSA5LjY2NTU1IDQwLjc2NzkgOS41OTg2NkMzOC4xODA1IDQuOTgzMjggMzQuOTk2IDMuNzQ1ODIgMzQuMDY3MiAzLjQ3ODI2QzMzLjcwMjMgMy4zNzc5MyAzMy4yNzExIDMuMzQ0NDggMzIuNzQwMyAzLjM0NDQ4SDMyLjU3NDVDMjkuMjkwNSAzLjM0NDQ4IDI2LjUwNDEgNi45ODk5NyAyNC42Nzk2IDEwLjE2NzJDLTYuODE4NzdlLTA1IDE5LjM2NDUgMy4yMTc1OCAzNi44MjI3IDMuNjQ4ODEgMzguNzYyNUMzLjk4MDUzIDQwLjUwMTcgNC43MTAzMSA0Mi4zNDExIDUuODA0OTcgNDQuMTQ3MkM1Ljk3MDgzIDQ0LjQxNDcgNi4xMzY2OSA0NC42ODIzIDYuMzY4ODkgNDUuMDE2N0w2LjYwMTA5IDQ1LjMxNzdDMTMuMzM0OSA1NS4yMTc0IDIyLjk4NzkgNTUuOTg2NiAyNS43NzQzIDU1Ljk4NjZDMjYuMzM4MiA1NS45ODY2IDI2LjY2OTkgNTUuOTg2NiAyNi42Njk5IDU1Ljk4NjZDMzIuMDc2OSA1NS42ODU2IDM2LjQ4ODcgNTQuODgyOSA0MS44NjI2IDUxLjczOTFDNDkuNjI0NyA0Ny4xOTA2IDU0LjQwMTQgNDEuNjM4OCA1Ni4wNiAzNS4yMTc0QzU3LjQyMDEgMzAgNTYuMjkyMiAyNS41NTE4IDU1LjQyOTggMjMuMjEwN0w1NS4zOTY2IDIzLjE3NzNaIiBmaWxsPSJibGFjayIgLz4KICAgIDxwYXRoIGQ9Ik00OS4wNjA5IDIwLjQwMTVDNDkuMDYwOSAyMC40MDE1IDU3LjI4NzUgMzQuODE2MiAzNy40NTA4IDQ2LjQ1NUMzMS4zMTQxIDUwLjA2NyAyNS45NDAyIDUxLjEwMzggMjEuNDk1MiA1MC42MzU2QzE2LjE4NzggNTAuMDY3IDEyLjE3NCA0Ny4zMjQ1IDkuNjUyOTcgNDQuMTgwN0M4LjE5MzQyIDQyLjM3NDcgNy4yMzE0NCA0MC40MzQ5IDYuODMzMzggMzguNzI5MkM2Ljc2NzAzIDM4LjUyODUgNi43MzM4NiAzOC4yOTQ0IDYuNzAwNjkgMzguMDkzOEM2LjcwMDY5IDM4LjA5MzggMS45NTcxNCAyMS40MDQ4IDI2LjkwMjIgMTIuNjc1N0MyNi45MDIyIDEyLjY3NTcgMzAuMDg2NyA2LjQyMTUyIDMyLjY0MDkgNi40NTQ5N0MzMy4wMDU4IDYuNDU0OTcgMzMuMzcwNyA2LjU4ODc1IDMzLjczNTYgNi44NTYzMUMzNS42OTI3IDguMjI3NTQgMzcuMDE5NiAxMi44NDI5IDM3LjAxOTYgMTIuODQyOUMzNy4wMTk2IDEyLjg0MjkgNDEuODI5NSAxMi4zNzQ3IDQ0LjM1MDUgMTQuMjE0MkM0NC4zNTA1IDE0LjIxNDIgNDQuODgxMyAxMy43Nzk0IDQ1LjYxMSAxMy4zMTEyQzQ2LjcwNTcgMTIuNjQyMyA0OC4zNjQzIDExLjkwNjUgNDkuNTU4NSAxMi41NzU0QzQ5LjY5MTEgMTIuNjQyMyA0OS44MjM4IDEyLjc0MjYgNDkuOTU2NSAxMi44NzY0QzUxLjkxMzYgMTQuNjgyNCA1MC4yODgyIDE4Ljk2MzMgNDkuMDYwOSAyMC40MDE1WiIgZmlsbD0id2hpdGUiIC8+CiAgICA8cGF0aCBkPSJNNDAuMTcwOSAyMy4yNDQxQzM5LjM0MTYgMjMuMDc2OSAzOC41MTIzIDIyLjk3NjYgMzcuNzE2MiAyMi45NzY2QzMyLjg0IDIyLjk3NjYgMzAuNjE3NSAyNi4wMiAzMC41MTggMjYuMTUzOEMyOS45ODcyIDI2Ljg4OTYgMzAuMTUzMSAyNy45MjY0IDMwLjg0OTcgMjguNDk1QzMxLjMxNDEgMjguODYyOSAzMS44NDQ4IDI4Ljg2MjkgMzEuODQ0OCAyOC44NjI5QzMyLjM0MjQgMjguODYyOSAzMi44NCAyOC42Mjg3IDMzLjE3MTcgMjguMTk0QzMzLjMzNzYgMjcuOTkzMyAzNC42OTc2IDI2LjM1NDUgMzcuNzQ5NCAyNi4zNTQ1QzM4LjI4MDEgMjYuMzU0NSAzOC44NzcyIDI2LjQyMTQgMzkuODM5MiAyNi41ODg2QzQwLjYzNTMgMjYuNTg4NiA0MS4zMzE5IDI2LjAyIDQxLjQ2NDYgMjUuMjE3NEM0MS42MzA1IDI0LjI4MDkgNDEuMDY2NiAyMy40MTEzIDQwLjE3MDkgMjMuMjEwN1YyMy4yNDQxWiIgZmlsbD0iYmxhY2siIC8+CiAgICA8cGF0aCBkPSJNMjQuNDE0NSAzMS41NzJDMjQuNDE0NSAzMS41NzIgMjQuMTQ5MSAzMS41NzIgMjQuMDE2NCAzMS42MDU1QzIxLjQ5NTMgMzIuMjQwOSAxOC45NzQzIDMyLjI3NDMgMTcuODQ2NSAzMi4yNzQzQzE2LjE4NzkgMzEuNDA0OCAxNC40NjMgMjkuNDY1IDEzLjkzMjIgMjguNzI5MkMxMy42MDA1IDI4LjI5NDQgMTMuMTM2MSAyOC4wNjAzIDEyLjYwNTMgMjguMDYwM0MxMi4yNDA1IDI4LjA2MDMgMTEuODc1NiAyOC4xOTQxIDExLjU3NyAyOC4zOTQ3QzEwLjg0NzIgMjguOTYzMyAxMC43MTQ2IDMwLjAzMzUgMTEuMjc4NSAzMC43NjkzQzExLjI3ODUgMzAuNzY5MyAxMy4yMDI0IDMzLjMxMTEgMTUuNTI0NSAzNC42NDg5QzE1LjE1OTYgMzYuMjIwOCAxNC4wNjQ5IDQwLjczNTkgMTMuODk5IDQyLjI0MDlDMTMuODMyNyA0Mi43MDkxIDEzLjk2NTQgNDMuMTQzOSAxNC4yNjM5IDQzLjUxMThDMTQuNTI5MyA0My44NDYzIDE0LjkyNzQgNDQuMDgwNCAxNS4zNTg2IDQ0LjE0NzNIMTUuNTU3NkMxNi40MjAxIDQ0LjE0NzMgMTcuMTE2NyA0My41MTE4IDE3LjIxNjIgNDIuNjQyMkMxNy4zNDg5IDQxLjQ3MTcgMTguMjc3NyAzNy41NTg2IDE4LjYwOTQgMzUuNjE4OEMxOS44Njk5IDM1LjYxODggMjIuMjU4MyAzNS40ODUxIDI0LjgxMjUgMzQuODgzQzI1LjcwODEgMzQuNjQ4OSAyNi4yMzg5IDMzLjc0NTkgMjYuMDM5OSAzMi44NDI5QzI1Ljg0MDggMzIuMDczNyAyNS4xNzc0IDMxLjUzODYgMjQuNDE0NSAzMS41Mzg2VjMxLjU3MloiIGZpbGw9ImJsYWNrIiAvPgogIDwvc3ZnPgo8L3N2Zz4K",
    maxConcurrency: 2,
    methods: [credentialMethod],

    // 每个账号的请求都从这里出去：上游不是 OpenAI 协议，直接接管 fetch
    async loader(getAuth) {
      const auth = await getAuth()
      let acc = decodeAccount(auth?.access ?? auth?.key ?? "")
      if (!acc) return {}

      let busy = false
      const rebootstrap = async () => {
        if (busy) return false
        busy = true
        try {
          acc = await buildAccount(acc.c, { prev: acc, proxy: acc.p })
          return true
        } catch (err) {
          log(`重新自举模板失败：${err?.message || err}`)
          return false
        } finally {
          busy = false
        }
      }

      return {
        baseURL: "https://api.capy.ai/v1",
        apiKey: "capy-magpie",
        headers: { "user-agent": `capy-magpie/${VERSION}` },
        async fetch(input, init) {
          const isRequest = typeof input !== "string" && !(input instanceof URL)
          const url = isRequest ? input.url : String(input)
          let bodyBuffer
          let signal
          if (isRequest) {
            bodyBuffer = Buffer.from(await input.clone().arrayBuffer())
            signal = init?.signal || input.signal
          } else {
            bodyBuffer = init?.body
            signal = init?.signal
          }
          let parsed = {}
          try {
            parsed = JSON.parse(Buffer.from(bodyBuffer || "").toString("utf8") || "{}")
          } catch { /* 交给 callCapyChat 报错 */ }

          let model = stripProviderPrefix(parsed.model)
          if (!model || model === "auto") model = DEFAULT_MODEL
          const meta = {
            orgId: acc.o,
            templateJam: acc.t,
            reasoning: "",
            device: acc.d,
          }
          const run = () => callCapyChat({
            cookie: acc.c,
            bodyBuffer,
            modelId: model,
            meta,
            fetchFn: makeFetch(acc.p),
            signal,
          })

          let res = await run()
          // 模板线程被删/过期 → 重新自举一次
          if (!res.ok) {
            let text = ""
            try { text = await res.clone().text() } catch { /* ignore */ }
            if (/没有可复用的线程|template_jam|template jam|jam not found|HTTP 404/i.test(text)) {
              if (await rebootstrap()) {
                meta.templateJam = acc.t
                res = await run()
              }
            }
          }
          return res
        },
        async usage(getAuth2) {
          const current = await getAuth2()
          const account = decodeAccount(current?.access ?? current?.key ?? "")
          if (!account) return { error: "账号缺少凭据", windows: [] }
          return { plan: "广告赞助免费", windows: [] }
        },
      }
    },
  },

  provider: {
    id: PROVIDER_ID,
    async models(provider, ctx) {
      const auth = ctx?.auth
      const acc = decodeAccount(auth?.access ?? auth?.key ?? "")
      if (!acc) return provider.models || fallbackModels()
      try {
        const session = createCapySession({ cookie: acc.c, fetchFn: makeFetch(acc.p) })
        return await fetchModels(session, acc.o, provider.models || fallbackModels())
      } catch {
        return provider.models || fallbackModels()
      }
    },
  },
})

export default CapyPlugin
