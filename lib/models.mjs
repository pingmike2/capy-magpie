// 模型表：Capy 的**零消耗**一方模型。
//
// 判据（见 lib/capy.mjs isFirstPartyModel）：auth=capy、非 byok、route.kind=capy
// 未锁、pricing 的 input/output/cacheRead 全是 0。实测这个账号下正好 3 个：
//   deepseek/deepseek-v4.1-flash-ads（ads）、particle/particle-1（纯免费）、zai/glm-5.3-flash-ads（ads）

import { capyModels } from "./capy.mjs"

export const PROVIDER_ID = "capy"

const FALLBACK = [
  { id: "deepseek/deepseek-v4.1-flash-ads", name: "DeepSeek V4.1 Flash (ads)", context: 1048576, output: 65536 },
  { id: "zai/glm-5.3-flash-ads", name: "GLM-5.3-Flash (ads)", context: 1048576, output: 65536 },
  { id: "particle/particle-1", name: "Particle-1 (free)", context: 1048576, output: 131072 },
]

export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-ads"

export function modelEntry(m) {
  return {
    name: m.name || m.id,
    limit: { context: m.context || 1048576, output: m.output || 65536 },
    tool_call: true,
  }
}

export function fallbackModels() {
  return Object.fromEntries(FALLBACK.map((m) => [m.id, modelEntry(m)]))
}

export function normalizeModels(items) {
  const out = {}
  for (const m of items || []) {
    if (!m || typeof m.id !== "string") continue
    out[m.id] = modelEntry({
      id: m.id,
      name: m.name,
      context: m.limits?.context ?? m.contextWindow,
      output: m.limits?.output ?? m.maxOutputTokens,
    })
  }
  return out
}

/** 账号能用的免费模型；失败由调用方回落到静态表。 */
export async function fetchModels(session, org, providerModels) {
  const items = await capyModels(session, org, { freeOnly: true })
  const list = normalizeModels(items)
  return Object.keys(list).length ? list : providerModels
}
