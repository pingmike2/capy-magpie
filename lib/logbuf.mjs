// 极简日志（原实现依赖网关自己的 logbuf/redact/settings-store，这里剥离）
const MAX = 300
const buf = []
export function logInfo(scope, msg) { push(scope, msg, "info") }
export function logWarn(scope, msg) { push(scope, msg, "warn") }
export function logError(scope, msg) { push(scope, msg, "error") }
function push(scope, msg, level) {
  buf.push({ at: Date.now(), scope, level, msg: String(msg) })
  if (buf.length > MAX) buf.shift()
  if (process.env.CAPY_DEBUG) console.error(`[${level}] ${scope}: ${msg}`)
}
export function recentLogs() { return buf }
