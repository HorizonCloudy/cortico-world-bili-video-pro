#!/usr/bin/env node
/**
 * 独立运行入口：不装进 Coopanion、不跑 check:extension，直接在自己机器上把包跑起来。
 *
 * 用法（在包目录下）：
 *   npm run doctor                              看这台机器能跑哪几种玩法
 *   npm run tools                               列出工具和事件
 *   npm run demo -- watch --mode text --bvid BV1xx411c7mD
 *   npm run demo -- watch --mode text --keyword 鲸鱼娘
 *   npm run demo -- watch --mode frames --bvid BV1xx411c7mD --frames 3
 *   npm run demo -- watch --mode text --bvid BV1xx411c7mD --engine ego   （用 ego 浏览器引擎）
 *
 * 为什么要有它：这个包本来是给宿主装载的 World，没有宿主就什么都干不了。这里用一个小假宿主
 * 把 start() / 工具调用 / 事件推送跑一遍，所以「能不能用」不用等装进桌宠才知道。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { BILI_VIDEO_PRO_DEFAULTS } from '../src/config.ts'
import { BILI_VIDEO_PRO } from '../src/definition.ts'

const run = promisify(execFile)
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const argv = process.argv.slice(2)
const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help'
const flags = {}
for (let i = cmd === argv[0] ? 1 : 0; i < argv.length; i += 1) {
  const a = argv[i]
  if (!a.startsWith('--')) continue
  const key = a.slice(2)
  const next = argv[i + 1]
  if (next && !next.startsWith('--')) { flags[key] = next; i += 1 } else { flags[key] = true }
}
const verbose = Boolean(flags.verbose)
const dataDir = String(flags.data ?? join(ROOT, '.run-data'))

const say = (s = '') => process.stdout.write(`${s}\n`)
const head = (s) => say(`\n== ${s} ==`)

/* ---------------------------------------------------------------- 假宿主 */

function makeHost() {
  const events = []
  const deferred = []
  const logs = []
  const line = (level) => (msg, data) => {
    logs.push({ level, msg })
    if (verbose || level === 'warn' || level === 'error') {
      process.stderr.write(`[${level}] ${msg}${data ? ` ${JSON.stringify(data)}` : ''}\n`)
    }
  }
  const log = { trace: () => {}, debug: line('debug'), info: line('info'), warn: line('warn'), error: line('error'), emit: () => {}, child: () => log }
  const host = {
    log,
    modelFacts: { name: 'standalone', input: ['text', 'image'] },
    store: { read: () => [], since: () => [] },
    pushEvent: async (e) => { const ev = { ...e, cursor: events.length + 1 }; events.push(ev); return ev },
    pushDeferred: (spec) => { deferred.push(spec) },
    drainPendingEvents: async () => [],
    blob: () => null,
    reportUsage: () => {},
  }
  return { host, events, deferred, logs }
}

function makeWorld() {
  mkdirSync(dataDir, { recursive: true })
  const cfg = structuredClone(BILI_VIDEO_PRO_DEFAULTS)
  // --engine ego|playwright|chrome：换浏览器引擎（默认 chrome）
  if (flags.engine === 'ego' || flags.engine === 'chrome' || flags.engine === 'playwright') cfg.browser.engine = flags.engine
  // --pw-browser firefox|webkit|chromium：兼容模式用哪种内核
  if (flags['pw-browser'] === 'firefox' || flags['pw-browser'] === 'webkit' || flags['pw-browser'] === 'chromium') cfg.browser.playwrightBrowser = flags['pw-browser']
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  return { world: BILI_VIDEO_PRO.create({ cfg, timezone, dataDir }), cfg }
}

/* ------------------------------------------------------------------ 命令 */

async function doctor() {
  const ok = (b) => (b ? 'OK  ' : '缺  ')
  const items = []

  const major = Number(process.versions.node.split('.')[0])
  items.push([ok(major >= 22), `Node ${process.versions.node}`, major >= 22 ? '' : '需要 ≥ 22'])

  const has = (p) => existsSync(join(ROOT, 'node_modules', p))
  items.push([ok(has('cortico')), 'cortico 运行时', has('cortico') ? '' : '跑 npm install'])
  items.push([ok(has('puppeteer-core') && has('qrcode')), 'puppeteer-core / qrcode', has('puppeteer-core') ? '' : '跑 npm install'])

  let ffmpeg = ''
  // 包内自带的优先（npm install 时会下），没有再看 PATH
  try {
    const mod = await import('@ffmpeg-installer/ffmpeg')
    const p = mod?.path ?? mod?.default?.path ?? ''
    if (p && existsSync(p)) {
      const r = await run(p, ['-version'], { timeout: 10_000, windowsHide: true })
      ffmpeg = r.stdout.split('\n')[0]
    }
  } catch { /* 没装包内版本 */ }
  if (!ffmpeg) {
    try { const r = await run('ffmpeg', ['-version'], { timeout: 10_000, windowsHide: true }); ffmpeg = r.stdout.split('\n')[0] }
    catch { ffmpeg = '' }
  }
  items.push([ok(Boolean(ffmpeg)), 'ffmpeg（自己看·有画面要）', ffmpeg ? ffmpeg.slice(0, 60) : '装 ffmpeg 或填「ffmpeg 路径」'])

  const browsers = [
    `${process.env.PROGRAMFILES ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env.LOCALAPPDATA ?? ''}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${process.env.PROGRAMFILES ?? 'C:\\Program Files'}\\Microsoft\\Edge\\Application\\msedge.exe`,
  ].filter(Boolean)
  const browser = browsers.find((p) => existsSync(p))
  items.push([ok(Boolean(browser)), 'Chrome / Edge（一起看要）', browser ? browser : '装一个，或在配置里填浏览器路径'])

  let api = ''
  try {
    const r = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
      signal: AbortSignal.timeout(10_000),
    })
    const j = await r.json()
    api = `HTTP ${r.status} / code ${j.code}`
  } catch (err) {
    api = `连不上（${err.message}）`
  }
  items.push([ok(Boolean(api.startsWith('HTTP'))), 'B 站接口', api])

  const jar = join(dataDir, 'bili-video-pro', 'cookies.json')
  let login = '没登录（字幕、高画质、评论会受限）'
  if (existsSync(jar)) {
    try { const list = JSON.parse(readFileSync(jar, 'utf8')); login = list.length ? `已存 ${list.length} 条 cookie` : login } catch { /* 坏文件当没登录 */ }
  }
  items.push([ok(false), '登录态', login])

  head('环境自检')
  for (const [mark, name, note] of items) say(`  ${mark} ${name.padEnd(30)} ${note}`)

  const canText = Boolean(api.startsWith('HTTP'))
  const canFrames = canText && Boolean(ffmpeg)
  const canTogether = canText && Boolean(browser)
  head('现在能跑哪几种')
  say(`  只看文字      ${canText ? '可以' : '不行（要能连 B 站接口）'}`)
  say(`  自己看·有画面 ${canFrames ? '可以' : '不行（要 ffmpeg）'}`)
  say(`  一起看        ${canTogether ? '可以' : '不行（要 Chrome/Edge）'}`)
  say('\n注意：没有登录态时字幕大概率拿不到，文字模式会退化到「简介 + 弹幕 + 热评」。')
}

function tools() {
  head(`工具（${BILI_VIDEO_PRO.describe.tools.length} 个）`)
  for (const t of BILI_VIDEO_PRO.describe.tools) {
    say(`  ${t.name.padEnd(16)} [${(t.tags ?? []).join(',')}] ${t.summary?.zh ?? t.description}`)
  }
  head(`事件（${BILI_VIDEO_PRO.describe.events.length} 个）`)
  for (const e of BILI_VIDEO_PRO.describe.events) say(`  ${e.type.padEnd(28)} [${e.trigger ?? '-'}] ${e.description.zh}`)
}

async function watch() {
  const mode = flags.mode === 'frames' ? 'frames' : 'text'
  const bvid = typeof flags.bvid === 'string' ? flags.bvid.trim() : undefined
  const keyword = typeof flags.keyword === 'string' ? flags.keyword.trim() : undefined
  const want = Number.isFinite(Number(flags.frames)) && Number(flags.frames) > 0 ? Number(flags.frames) : undefined

  if (bvid && !/^BV[0-9A-Za-z]{10}$/.test(bvid)) {
    say(`BV 号不对：${bvid}（形如 BV1xx411c7mD）`)
    process.exitCode = 2
    return
  }
  if (!bvid && !keyword && !flags.random) {
    say('要么给 --bvid，要么给 --keyword；想让它按配置自己挑，加 --random。')
    process.exitCode = 2
    return
  }

  const { world } = makeWorld()
  const { host, events, deferred } = makeHost()
  head('启动 World（假宿主）')
  await world.start(host)
  say(`  已启动，数据目录 ${dataDir}`)

  const tool = world.tools().find((t) => t.name === 'bvp_watch_now')
  if (!tool) throw new Error('找不到 bvp_watch_now')
  head(`看一条（mode=${mode}${bvid ? `, bvid=${bvid}` : ''}${keyword ? `, keyword=${keyword}` : ''}${want ? `, frames=${want}` : ''}）`)
  const t0 = Date.now()
  const out = await tool.handler({ mode, bvid, keyword, frames: want, ...(flags.random ? { keyword: undefined } : {}) }, {})
  say(`  ${(Date.now() - t0) / 1000}s`)
  say(`  回执：${out.text}`)

  for (const spec of deferred) {
    if (typeof spec.render !== 'function') continue
    const rendered = await spec.render()
    if (!rendered) continue
    events.push({ type: spec.type, text: rendered.text, blobs: rendered.blobs })
  }

  head(`推到桌面的事件（${events.length} 条）`)
  if (!events.length) say('  一条都没有——这一步就算没跑通。')
  for (const e of events) {
    say(`\n[${e.type}]`)
    say(e.text ?? '(无正文)')
    for (const b of e.blobs ?? []) say(`  <附件> ${b.name ?? b.mime} ${b.bytes?.length ?? '?'} 字节`)
    const n = (e.text ?? '').length
    say(`  （正文 ${n} 字；按 1 字 ≈ 1 token 粗估，图片另算）`)
  }

  await world.stop()
}

function help() {
  say(`cortico-world-bili-video-pro · 独立运行入口

  npm run doctor                                  环境自检：三种玩法各缺什么
  npm run tools                                   列出工具和事件
  npm run demo -- watch --mode text --bvid BV...   自己看一条，只看文字
  npm run demo -- watch --mode frames --bvid BV... --frames 3
  npm run demo -- watch --mode text --keyword 鲸鱼娘
  npm run demo -- watch --mode text --random       按配置的方向自己挑

可选：--data <目录> 换数据目录（默认 .run-data），--verbose 打开框架日志。
不需要 Coopanion，也不需要跑 check:extension。`)
}

try {
  if (cmd === 'doctor') await doctor()
  else if (cmd === 'tools') tools()
  else if (cmd === 'watch') await watch()
  else help()
} catch (err) {
  process.stderr.write(`\n出错了：${err?.stack ?? err}\n`)
  process.exitCode = 1
}
