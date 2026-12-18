// 纯函数单测（不需要账号）：node --test test/
import test from "node:test"
import assert from "node:assert/strict"

import { encodeAccount, decodeAccount } from "../index.mjs"
import { parseCredential } from "../lib/login.mjs"
import { isFirstPartyModel, extractAnswer } from "../lib/capy.mjs"
import { fallbackModels, normalizeModels } from "../lib/models.mjs"
import { buildPlainPrompt, parseToolDecision, TOOL_PROTOCOL, regionRefusal } from "../lib/chat.mjs"

test("账号存档能原样解回来，坏数据返回 null", () => {
  const acc = { c: "eyJhbGciOi.cookie.sig", o: "org_1", t: "jam_1", d: { deviceId: "device_1", token: "capyd_x" } }
  const back = decodeAccount(encodeAccount(acc))
  assert.equal(back.o, "org_1")
  assert.equal(back.t, "jam_1")
  assert.equal(back.d.token, "capyd_x")
  assert.equal(decodeAccount("capy1:not-base64!!"), null)
  assert.equal(decodeAccount("garbage"), null)
})

test("凭据解析：cookie / __client= / 邮箱:密码", () => {
  assert.equal(parseCredential("eyJhbGciOi.a.b").kind, "cookie")
  const c = parseCredential("__client=eyJhbGciOi.a.b; other=1")
  assert.equal(c.kind, "cookie")
  assert.equal(c.cookie, "eyJhbGciOi.a.b")
  const p = parseCredential("me@example.com:pa:ss:word")
  assert.equal(p.kind, "password")
  assert.equal(p.email, "me@example.com")
  assert.equal(p.password, "pa:ss:word")
  assert.equal(parseCredential("  ").kind, "empty")
})

test("凭据末尾可以挂出口代理", () => {
  const withProxy = parseCredential("me@example.com:pw|http://u:p@1.2.3.4:8080")
  assert.equal(withProxy.kind, "password")
  assert.equal(withProxy.password, "pw")
  assert.equal(withProxy.proxy, "http://u:p@1.2.3.4:8080")
  const cookieWithProxy = parseCredential("__client=eyJhbGciOi.a.b|socks5://h:1080")
  assert.equal(cookieWithProxy.kind, "cookie")
  assert.equal(cookieWithProxy.cookie, "eyJhbGciOi.a.b")
  assert.equal(cookieWithProxy.proxy, "socks5://h:1080")
  assert.equal(parseCredential("me@example.com:pw").proxy, "")
})

test("地区限制的拒绝文本被识别成错误而不是正文", () => {
  const msg = "The free version of this model, supported by ads, is available only in these countries: United States, Canada, United Kingdom, Australia, New Zealand, and Ireland. Pick the paid version"
  const hint = regionRefusal(msg)
  assert.ok(hint.includes("United States"))
  assert.equal(regionRefusal("你好，我是一个模型"), "")
})

test("免费模型判据：三项价格为 0 才算，缺一条就排除", () => {
  const ok = { id: "a", auth: "capy", byok: false, route: { kind: "capy" }, pricing: { input: 0, output: 0, cacheRead: 0 } }
  assert.equal(isFirstPartyModel(ok), true)
  assert.equal(isFirstPartyModel({ ...ok, pricing: { input: 1, output: 0, cacheRead: 0 } }), false)
  assert.equal(isFirstPartyModel({ ...ok, byok: true }), false)
  assert.equal(isFirstPartyModel({ ...ok, route: { kind: "byok" } }), false)
  assert.equal(isFirstPartyModel({ ...ok, unavailable: "x" }), false)
  assert.equal(isFirstPartyModel({ ...ok, route: { kind: "capy", locked: true } }), false)
})

test("模型表：静态兜底 3 个，上游条目按 limits 归一", () => {
  const fb = fallbackModels()
  assert.deepEqual(Object.keys(fb).sort(), [
    "deepseek/deepseek-v4.1-flash-ads",
    "particle/particle-1",
    "zai/glm-5.3-flash-ads",
  ])
  const norm = normalizeModels([{ id: "x/y", name: "Y", limits: { context: 1000, output: 20 } }])
  assert.equal(norm["x/y"].limit.context, 1000)
  assert.equal(norm["x/y"].limit.output, 20)
  assert.equal(norm["x/y"].tool_call, true)
})

test("事件抽取：只认 committed assistant，thinking 不进正文", () => {
  const events = [
    { kind: "assistant", state: "streaming", payload: { blocks: [{ type: "text", text: "半句" }] } },
    {
      kind: "assistant",
      state: "committed",
      payload: {
        blocks: [{ type: "thinking", text: "想一想" }, { type: "text", text: "最终答案" }],
        usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 8 },
        stopReason: "stop",
      },
    },
  ]
  const r = extractAnswer(events)
  assert.equal(r.text, "最终答案")
  assert.equal(r.steps, 1)
  assert.equal(r.usage.inputTokens, 10)
  assert.equal(r.usage.outputTokens, 3)
})

test("prompt 折叠：system 置顶，多轮按顺序", () => {
  const prompt = buildPlainPrompt([
    { role: "system", content: "S" },
    { role: "user", content: "U1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "U2" },
  ])
  assert.ok(prompt.includes("S"))
  assert.ok(prompt.indexOf("U1") < prompt.indexOf("U2"))
  assert.ok(prompt.includes(TOOL_PROTOCOL) === false)
})

test("工具决策：非 JSON 的纯文本被当成最终回答", () => {
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }]
  const d = parseToolDecision("就是一段普通回答", "nonce-1", "auto", tools, true)
  assert.equal(d.toolCalls.length, 0)
  assert.equal(d.content, "就是一段普通回答")
})

test("工具决策：包在 markdown 代码块里也能解析", () => {
  const tools = [{ type: "function", function: { name: "get_time", parameters: { type: "object", properties: { tz: { type: "string" } }, required: ["tz"] } } }]
  const nonce = "n-1"
  const fenced = "```json\n" + JSON.stringify({ protocol: TOOL_PROTOCOL, request_id: nonce, kind: "tool_calls", calls: [{ name: "get_time", arguments: { tz: "UTC" } }] }) + "\n```"
  const d = parseToolDecision(fenced, nonce, "auto", tools, true)
  assert.equal(d.toolCalls.length, 1)
  assert.equal(d.toolCalls[0].function.name, "get_time")
  assert.equal(d.finishReason, "tool_calls")

  const withProse = "好的，我来调用工具：" + JSON.stringify({ protocol: TOOL_PROTOCOL, request_id: nonce, kind: "final", content: "答案" })
  const d2 = parseToolDecision(withProse, nonce, "auto", tools, true)
  assert.equal(d2.content, "答案")
})

test("登录方法：用 password prompt 让宿主把输入放进 inputs.credential", async () => {
  const { CapyPlugin } = await import("../index.mjs")
  const plugin = await CapyPlugin()
  const m = plugin.auth.methods[0]
  assert.equal(m.type, "api")
  assert.ok(Array.isArray(m.prompts) && m.prompts.length === 1)
  assert.equal(m.prompts[0].type, "password")
  assert.equal(m.prompts[0].key, "credential")
  // 输入为空时（宿主没传）必须给出可读的失败，不能崩
  const r = await m.authorize({})
  assert.equal(r.type, "failed")
  assert.ok(r.error.includes("__client") || r.error.includes("cookie"))
})
