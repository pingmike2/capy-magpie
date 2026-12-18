// 出网 fetch：给请求挂一个出口代理。
//
// 为什么需要：Capy 的两个广告赞助模型有**地区限制**（仅 US/CA/UK/AU/NZ/IE 的 IP 可用），
// 境外机器直连会被拒（返回一句 "The free version of this model, supported by ads,
// is available only in these countries…"）。粒子模型（particle-1）没有这个限制。
//
// 代理形态：
//   http://user:pass@host:port   → Bun 直接吃 init.proxy；Node 用 undici 的 ProxyAgent
//   socks5://user:pass@host:port → Bun 不认 socks，走 lib/socks.mjs 的本地 CONNECT 桥
//
// 都不支持时退化成直连（并打一条警告），至少 particle-1 还能用。

import { socksBridgePort } from "./socks.mjs"

const nodeAgentCache = new Map()
const normProxy = (u) => String(u || "").trim().replace(/\/+$/, "")
const isSocks = (u) => /^socks(4|5)?[a-z]*:\/\//i.test(u)
const isBun = typeof globalThis.Bun !== "undefined"

async function nodeAgent(proxyUrl) {
  const key = normProxy(proxyUrl)
  if (nodeAgentCache.has(key)) return nodeAgentCache.get(key)
  const { ProxyAgent } = await import("undici")
  const agent = new ProxyAgent(key)
  nodeAgentCache.set(key, agent)
  return agent
}

/**
 * @param {string} [proxy] http://user:pass@host:port 或 socks5://…
 * @returns {(url: any, init?: any) => Promise<Response>}
 */
export function makeFetch(proxy) {
  const url = normProxy(proxy)
  if (!url) return fetch

  if (isBun) {
    if (isSocks(url)) {
      // Bun 只认 http(s) 代理：进程内起一个 CONNECT 桥（见 lib/socks.mjs）
      return async (input, init = {}) => {
        const port = await socksBridgePort(url)
        return fetch(input, { ...init, proxy: `http://127.0.0.1:${port}` })
      }
    }
    return (input, init = {}) => fetch(input, { ...init, proxy: url })
  }

  if (isSocks(url)) {
    if (process.env.CAPY_DEBUG) console.error("[capy] Node 下不支持 socks5 出口，改直连（用 Bun 运行即可）")
    return fetch
  }

  return async (input, init = {}) => {
    try {
      const agent = await nodeAgent(url)
      return await fetch(input, { ...init, dispatcher: agent })
    } catch (err) {
      if (process.env.CAPY_DEBUG) console.error(`[capy] 代理不可用，改直连：${err?.message || err}`)
      return fetch(input, init)
    }
  }
}
