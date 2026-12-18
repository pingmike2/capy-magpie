// SOCKS5 → 本地 HTTP CONNECT 桥。
//
// 为什么需要：Bun 的 fetch 只认 http(s) 代理（给 socks5:// 会抛
// "UnsupportedProxyProtocol"）。所以这里在进程内起一个只监听 127.0.0.1 的
// HTTP 代理，收到 CONNECT 就自己去跟 SOCKS5 代理握手、建立隧道，再原样转发。
// 对 Bun 来说它就是个普通 http 代理，于是 `fetch(url, { proxy })` 照常工作。

import net from "node:net"
import http from "node:http"

function parseProxy(url) {
  const u = new URL(url)
  return {
    host: u.hostname,
    port: Number(u.port || 1080),
    user: decodeURIComponent(u.username || ""),
    pass: decodeURIComponent(u.password || ""),
  }
}

function readAtLeast(sock, want) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0)
    const onData = (d) => {
      buf = Buffer.concat([buf, d])
      if (buf.length >= want) {
        sock.off("data", onData)
        sock.off("error", onError)
        sock.off("close", onClose)
        resolve(buf)
      }
    }
    const onError = (e) => { sock.off("data", onData); reject(e) }
    const onClose = () => { sock.off("data", onData); reject(new Error("socks5 连接提前关闭")) }
    sock.on("data", onData)
    sock.once("error", onError)
    sock.once("close", onClose)
  })
}

/** 建立 SOCKS5 到 targetHost:targetPort 的 TCP 隧道，返回已连通的 socket。 */
async function socksConnect(proxy, targetHost, targetPort) {
  const sock = net.connect(proxy.port, proxy.host)
  sock.setTimeout(20000, () => sock.destroy(new Error("socks5 连接超时")))
  await new Promise((res, rej) => { sock.once("connect", res); sock.once("error", rej) })

  const withAuth = Boolean(proxy.user || proxy.pass)
  // greeting
  sock.write(Buffer.from(withAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]))
  let reply = await readAtLeast(sock, 2)
  if (reply[0] !== 0x05) throw new Error("socks5 版本不符")
  if (reply[1] === 0x02) {
    if (!withAuth) throw new Error("socks5 要求认证，但代理地址里没带用户名密码")
    const u = Buffer.from(proxy.user, "utf8")
    const p = Buffer.from(proxy.pass, "utf8")
    sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]))
    reply = await readAtLeast(sock, 2)
    if (reply[1] !== 0x00) throw new Error("socks5 认证失败")
  } else if (reply[1] !== 0x00) {
    throw new Error("socks5 不接受认证方式")
  }

  // CONNECT（域名形式，让代理自己解析）
  const host = Buffer.from(targetHost, "utf8")
  sock.write(Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]),
    host,
    Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
  ]))
  reply = await readAtLeast(sock, 10)
  if (reply[0] !== 0x05) throw new Error("socks5 回包异常")
  if (reply[1] !== 0x00) {
    const codes = { 1: "general failure", 2: "not allowed", 3: "network unreachable", 4: "host unreachable", 5: "connection refused", 6: "ttl expired", 7: "command not supported", 8: "address type not supported" }
    throw new Error(`socks5 CONNECT 被拒：${codes[reply[1]] || "code " + reply[1]}`)
  }
  sock.removeAllListeners("data")
  sock.setTimeout(0)
  return sock
}

const bridges = new Map()   // normalized proxy url → Promise<port>

/** 取（或启动）指向该 socks5 代理的本地 HTTP 代理端口。 */
export function socksBridgePort(proxyUrl) {
  const key = String(proxyUrl).trim().replace(/\/+$/, "")
  if (bridges.has(key)) return bridges.get(key)
  const proxy = parseProxy(key)
  const promise = new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      res.writeHead(405, { "content-type": "text/plain" })
      res.end("this port only speaks CONNECT")
    })
    server.on("connect", async (req, clientSock, head) => {
      // 目标可能是 域名:端口，也可能是 [::1]:端口
      const target = String(req.url || "")
      const cut = target.lastIndexOf(":")
      const host = target.slice(0, cut).replace(/^\[|\]$/g, "")
      const port = Number(target.slice(cut + 1) || 443)
      try {
        const upstream = await socksConnect(proxy, host, port)
        clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head?.length) upstream.write(head)
        upstream.pipe(clientSock)
        clientSock.pipe(upstream)
        const done = () => { try { upstream.destroy() } catch { /* noop */ } try { clientSock.destroy() } catch { /* noop */ } }
        upstream.on("error", done)
        clientSock.on("error", done)
      } catch (err) {
        try { clientSock.end("HTTP/1.1 502 Bad Gateway\r\n\r\n") } catch { /* noop */ }
      }
    })
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => resolve(server.address().port))
  })
  bridges.set(key, promise)
  return promise
}
