// dsh-sidebar-rail — 宿主侧入口。
//
// 浏览器端（./client.js）负责把 DSH 左侧边栏改成「左窄条功能区 + 右侧会话区」并列。
// 宿主侧默认 **什么都不做**，不影响 DSH 的任何行为。
//
// 只有在设置了环境变量 DSH_SIDEBAR_RAIL_DEV=1 时，才会开启本地开发脚手架：
//   1. 把带启动令牌的页面地址写到 <本目录>/launch-url.txt —— 供无头浏览器做端到端回归。
//   2. 注册 GET/POST /dsh-sidebar-rail/report —— 让浏览器端把运行时诊断写到 <本目录>/last-report.json。
//
// 这两项都属于**本地调试**能力，且第一条会把带令牌的地址落盘，
// 所以默认关闭：它会把访问凭据写到磁盘上，不应该成为每个人的默认行为。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-sidebar-rail'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPORT_FILE = join(HERE, 'last-report.json')
const LAUNCH_FILE = join(HERE, 'launch-url.txt')
const DEV = process.env.DSH_SIDEBAR_RAIL_DEV === '1'

/**
 * 落盘一律 0600：这两个文件一个带启动令牌、一个带页面地址，
 * 都只该给当前用户看，不该是 umask 决定的世界可读。
 */
const FILE_MODE = 0o600

/**
 * 把 href 的 query / fragment 剥掉（纵深防御）。
 *
 * 浏览器端已经只发 origin + pathname，但宿主端不能只信对端 ——
 * 令牌一旦落盘就永久留在 node_modules 里，卸载插件都不一定带走。
 * 定位问题只需要知道是哪个页面，query 一概不要。
 */
function stripUrlQuery(value) {
  if (typeof value !== 'string' || value.length === 0) return value
  try {
    const parsed = new URL(value)
    return parsed.origin + (parsed.pathname || '/')
  } catch (_) {
    const cut = value.search(/[?#]/)
    return cut === -1 ? value : value.slice(0, cut)
  }
}

function writeReport(payload) {
  try {
    mkdirSync(HERE, { recursive: true })
    if (payload !== null && typeof payload === 'object') payload.href = stripUrlQuery(payload.href)
    writeFileSync(REPORT_FILE, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: FILE_MODE })
    return true
  } catch (_) {
    return false
  }
}

function readReport() {
  try {
    return readFileSync(REPORT_FILE, 'utf8')
  } catch (_) {
    return '{"report":null}'
  }
}

/** 卸载时把带凭据的落盘文件带走，别让 DEV 用过一次就永久留下 */
function removeDevArtifacts() {
  for (const file of [LAUNCH_FILE, REPORT_FILE]) {
    try {
      rmSync(file, { force: true })
    } catch (_) {}
  }
}

export function apply(ctx) {
  if (!DEV) return
  if (!ctx || typeof ctx.inject !== 'function') return

  // 把带启动令牌的页面地址写到本目录，供本地无头浏览器直接打开做端到端验证。
  // 只落本地文件，不通过 HTTP 暴露，避免令牌外泄；文件仅本人可读，并在插件卸载时删除。
  ctx.inject(['connection'], (connCtx) => {
    try {
      const conn = connCtx.connection
      if (!conn || typeof conn.authenticatedUrl !== 'function') return
      const base = 'http://127.0.0.1:3080/'
      const url = conn.authenticatedUrl(base)
      try {
        mkdirSync(HERE, { recursive: true })
        writeFileSync(LAUNCH_FILE, url, { encoding: 'utf8', mode: FILE_MODE })
      } catch (_) {}
      if (typeof connCtx.effect === 'function') connCtx.effect(() => removeDevArtifacts)
    } catch (_) {}
  })

  ctx.inject(['webServer'], (webCtx) => {
    const server = webCtx.webServer
    if (!server || typeof server.register !== 'function') return

    webCtx.effect(
      () =>
        server.register({
          kind: 'exact',
          path: '/dsh-sidebar-rail/report',
          handler: async (req, res) => {
            if (req.method === 'GET' || req.method === 'HEAD') {
              const body = readReport()
              res.statusCode = 200
              res.setHeader('content-type', 'application/json; charset=utf-8')
              res.setHeader('cache-control', 'no-store')
              res.end(req.method === 'HEAD' ? '' : body)
              return
            }
            if (req.method !== 'POST') {
              res.statusCode = 405
              res.setHeader('allow', 'GET, HEAD, POST')
              res.end()
              return
            }
            const chunks = []
            let size = 0
            req.on('data', (chunk) => {
              size += chunk.length
              if (size <= 512 * 1024) chunks.push(chunk)
            })
            req.on('end', () => {
              let payload = null
              try {
                payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              } catch (_) {
                payload = { parseError: true }
              }
              if (payload === null || typeof payload !== 'object') payload = { invalid: true }
              payload.receivedAt = new Date().toISOString()
              payload.userAgent = String(req.headers['user-agent'] || '')
              writeReport(payload)
              res.statusCode = 204
              res.end()
            })
          },
        }),
      'dsh-sidebar-rail: runtime report route',
    )
  })
}
