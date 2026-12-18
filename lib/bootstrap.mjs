// 自举：没有「设备线程」模板时，自己扮演一台设备建一条。
//
// 为什么需要（协议结论，来自 capy2api-go/internal/capy/sidethread.go）：
//   广告模型只能通过**子线程**跑（thread 模式）；子线程必须挂在一条设备线程下，
//   而建设备线程要求「设备在线」。我们没装桌面端 —— 所以用 Clerk 会话纯 HTTP
//   注册一台设备，拿 capyd_ 令牌连上设备隧道（自称一台设备），把模板线程建出来，
//   然后就可以断开：子线程本身不走设备在线校验。
//
// 设备上的一切 invoke（读文件/跑命令）一律回「不可用」—— 云端 agent 不会在本机
// 执行任何东西（纯文本策略，见 lib/device.mjs respondInvoke）。

import os from "node:os"
import { randomUUID } from "node:crypto"
import { capyEnrollDevice, listJams, createDeviceJam, deleteJams } from "./capy.mjs"
import { startDeviceDaemon } from "./device.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 找一条能当模板的设备线程（非子线程、primaryMachine.kind=device）。 */
export async function findTemplate(session, org) {
  const jams = await listJams(session, org, { limit: 50 })
  for (const j of jams) {
    if (j.archived || !j.id || j.parentJamId) continue
    if (j.primaryMachineKind === "device") return j.id
  }
  return ""
}

/** 注册一台设备并发令牌（已有则复用）。 */
export async function enroll(session, org, prev) {
  if (prev?.deviceId && prev?.token) return prev
  // ★ 服务端只接受 arm64（x64 一律 400 空 body）：注册时按 arm64 自报，不影响实际行为
  const d = await capyEnrollDevice(session, {
    name: "capy-magpie",
    hostname: os.hostname?.() || "magpie",
    os: process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
    arch: "arm64",
    org,
  })
  return { deviceId: d.deviceId, token: d.token }
}

/**
 * 确保账号有一条模板设备线程。返回 { templateJam, device }。
 * @param {object} p.session  createCapySession 的返回
 * @param {string} p.org
 * @param {object} [p.device] 之前存下的设备凭据（没有就现注册）
 */
export async function ensureTemplateJam({ session, org, device, log = () => {} }) {
  let existing = await findTemplate(session, org).catch(() => "")
  if (existing) return { templateJam: existing, device }

  const dev = await enroll(session, org, device)
  log(`capy: 设备已注册 ${dev.deviceId}，连隧道建模板线程…`)
  const daemon = startDeviceDaemon({
    token: dev.token,
    deviceId: dev.deviceId,
    hostname: "capy-magpie",
    workspace: "/workspace",
  })
  let templateJam = ""
  try {
    for (let i = 0; i < 40; i += 1) {
      if (daemon.status().online) break
      await sleep(500)
    }
    if (!daemon.status().online) throw new Error("设备隧道没连上（" + (daemon.status().lastError || "超时") + "）")
    const jamId = await createDeviceJam(session, org, {
      deviceId: dev.deviceId,
      model: "deepseek/deepseek-v4.1-flash-ads",
      message: "capy-magpie template — 不需要回复，这条线程只用来派生后端子线程。",
      title: "capy-magpie",
    })
    templateJam = jamId
    await sleep(1500)
  } finally {
    daemon.stop()
  }
  existing = await findTemplate(session, org).catch(() => "")
  return { templateJam: existing || templateJam, device: dev }
}
