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

/**
 * 报告请求体上限。
 *
 * 诊断 JSON 正常几 KB，最大的一份（带几何 + 兼容探测 + 错误列表）也就几十 KB。
 * 512 KB 已经是宽松到不能再宽松的上限：给一条正常路径留足余量，
 * 同时把「挂一个大 body 把宿主内存吃掉」这条路堵死。
 */
const MAX_REPORT_BYTES = 512 * 1024

/**
 * 判断请求是不是来自本机。
 *
 * 光看 req.socket.remoteAddress 是不够的：
 *  - 反向代理会把所有外部请求都以 127.0.0.1 的形式转进来，这时 remoteAddress 恒为本机，
 *    只有 X-Forwarded-For 里还留着真实来源；
 *  - IPv4-mapped IPv6（::ffff:127.0.0.1）要按 IPv4 那一套比对；
 *  - 端口不同不代表不是本机，但 ::1 与 127.0.0.1 是两套地址族，都要放行。
 * 所以做法是「本机 socket + 没有任何转发的真实来源」才算本机：宁可多拒，不可漏放。
 */
function isLoopbackRequest(req) {
  const forwarded = req.headers && req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) return false
  const real = req.headers && req.headers['x-real-ip']
  if (typeof real === 'string' && real.trim().length > 0) return false
  const address = req.socket && typeof req.socket.remoteAddress === 'string' ? req.socket.remoteAddress : ''
  if (address.length === 0) return false
  const bare = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return bare === '127.0.0.1' || bare === '::1' || bare === 'localhost'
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
            // 本机以外一律拒绝。这个路由只为「本机浏览器把诊断写回本机」存在，
            // 没有远程调用它的正当用途；而它会把 body 落到磁盘上，是个白送的写入面。
            // 提示词里那句「只允许本机」说的就是这里 —— 以前只是注释，现在是拦人的代码。
            if (!isLoopbackRequest(req)) {
              res.statusCode = 403
              res.setHeader('content-type', 'text/plain; charset=utf-8')
              res.end('local only')
              return
            }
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
            // 声明长度就已经超限的，连 body 都不必读：直接 413 收摊。
            const declared = Number(req.headers['content-length'])
            if (Number.isFinite(declared) && declared > MAX_REPORT_BYTES) {
              res.statusCode = 413
              res.setHeader('content-type', 'text/plain; charset=utf-8')
              res.end('payload too large (limit ' + MAX_REPORT_BYTES + ' bytes)')
              return
            }
            const chunks = []
            let size = 0
            let tooLarge = false
            req.on('data', (chunk) => {
              if (tooLarge) return
              size += chunk.length
              // 没有 content-length 的 chunked 请求只能边读边数：一超限就停止累积、
              // 立刻回 413 并掐断连接，剩下的字节不再收 —— 否则「不累积」也挡不住
              // 对方继续往 socket 里灌数据。
              if (size > MAX_REPORT_BYTES) {
                tooLarge = true
                res.statusCode = 413
                res.setHeader('content-type', 'text/plain; charset=utf-8')
                res.end('payload too large (limit ' + MAX_REPORT_BYTES + ' bytes)')
                req.destroy()
                return
              }
              chunks.push(chunk)
            })
            req.on('error', () => {
              // 连接被对方掐断：不值得写磁盘，也不该往外抛
              if (!res.writableEnded) {
                res.statusCode = 400
                res.end()
              }
            })
            req.on('end', () => {
              if (tooLarge) return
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
