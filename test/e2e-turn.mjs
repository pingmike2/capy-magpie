// 端到端：子线程跑广告模型（需要真实账号，走环境变量）
//
//   CAPY_COOKIE=<__client cookie> node test/e2e-turn.mjs deepseek/deepseek-v4.1-flash-ads "你好"
//
// org 会自己查，模板线程会自己找（没有就用 lib/bootstrap.mjs 自举）。
import { createCapySession, runTurn, capyOrganizations } from "../lib/capy.mjs"
import { ensureTemplateJam } from "../lib/bootstrap.mjs"

const cookie = process.env.CAPY_COOKIE || ""
if (!cookie) { console.error("缺少 CAPY_COOKIE"); process.exit(2) }
const model = process.argv[2] || "deepseek/deepseek-v4.1-flash-ads"
const prompt = process.argv[3] || "只回一句话：你是谁？"

const session = createCapySession({ cookie, fetchFn: fetch })
const org = (await capyOrganizations(session))[0].id
const { templateJam } = await ensureTemplateJam({ session, org, log: console.log })
console.log("org", org, "model", model, "template", templateJam)

const t0 = Date.now()
const r = await runTurn(session, org, { prompt, model, timeoutMs: 180000 })
console.log("ms", Date.now() - t0)
console.log("text:", JSON.stringify(r.text))
console.log("usage", JSON.stringify(r.usage), "stop", r.stopReason, "steps", r.steps, "providerModel", r.providerModel)
