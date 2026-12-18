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
    icon: "https://capy.ai/favicon.ico",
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
