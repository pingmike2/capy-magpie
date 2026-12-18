// WebSocket 兼容层：优先用 npm 的 `ws`（Node 下唯一能带自定义 header 的实现），
// 没有就退回全局 WebSocket（Bun 的 WebSocket 支持 `new WebSocket(url, { headers })`），
// 再包一层把浏览器风格的 addEventListener 变成 ws 风格的 .on/.ping/.terminate。
//
// device.mjs 里用的接口只有：.on(open|message|close|error|pong)、.send、.close、
// .terminate、.ping、.readyState === 1。

export async function loadWebSocket() {
  try {
    const mod = await import("ws")
    const impl = mod.default || mod.WebSocket
    if (typeof impl === "function") return impl
  } catch { /* 没有 ws 包 */ }
  const Native = globalThis.WebSocket
  if (!Native) throw new Error("没有可用的 WebSocket 实现（装 ws 或换 Bun）")
  return class WSCompat {
    constructor(url, opts = {}) {
      this._h = new Map()
      this._ws = new Native(url, { headers: opts.headers || {}, ...(opts.origin ? { origin: opts.origin } : {}) })
      this._ws.binaryType = "arraybuffer"
      this._ws.addEventListener("open", () => this._emit("open"))
      this._ws.addEventListener("message", (e) => {
        const d = e.data
        const buf = typeof d === "string" ? Buffer.from(d) : Buffer.from(new Uint8Array(d))
        this._emit("message", buf)
      })
      this._ws.addEventListener("close", (e) => this._emit("close", e))
      this._ws.addEventListener("error", (e) => this._emit("error", e))
    }
    get readyState() { return this._ws.readyState }
    on(event, fn) { (this._h.get(event) || this._h.set(event, []).get(event)).push(fn); return this }
    _emit(event, arg) {
      for (const fn of this._h.get(event) || []) {
        try { fn(arg) } catch { /* 事件处理器异常不打断连接 */ }
      }
    }
    send(data) { this._ws.send(data) }
    ping() { /* 浏览器 WebSocket 没有 ping 帧，靠应用层心跳 */ }
    close() { try { this._ws.close() } catch { /* noop */ } }
    terminate() { this.close() }
  }
}
