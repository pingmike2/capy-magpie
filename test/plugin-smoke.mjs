// 模拟 magpie 调用整个插件：authorize(邮箱:密码) → loader.fetch(chat/completions)
import { CapyPlugin, decodeAccount } from "../index.mjs"

const EXE = process.argv[2] || "deepseek/deepseek-v4.1-flash-ads"
const CRED = process.env.CAPY_CRED || ""
const plugin = await CapyPlugin()
console.log("config models:", Object.keys((await (async () => { const c = {}; await plugin.config(c); return c.provider.capy.models })())))

const m = plugin.auth.methods[0]
const res = await m.authorize(CRED)
if (res.type !== "success") { console.log("authorize FAILED:", res); process.exit(1) }
console.log("authorize ok:", res.accountId, "org", res.orgId)
const acc = decodeAccount(res.access)
console.log("account keys:", Object.keys(acc), "template", acc.t, "device", acc.d?.deviceId)

const loader = await plugin.auth.loader(async () => ({ access: res.access }))
const body = JSON.stringify({
  model: `capy/${EXE}`,
  messages: [{ role: "system", content: "你是一个简洁的助手。" }, { role: "user", content: "用一句话回答：1+1 等于几？" }],
})
const t0 = Date.now()
const out = await loader.fetch("https://api.capy.ai/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body,
})
console.log("status", out.status, "ms", Date.now() - t0)
const text = await out.text()
if (!out.ok) { console.log("ERR BODY", text.slice(0, 500)) } else {
  const j = JSON.parse(text)
  console.log("content:", JSON.stringify(j.choices?.[0]?.message?.content))
  console.log("usage:", JSON.stringify(j.usage), "finish:", j.choices?.[0]?.finish_reason)
}
