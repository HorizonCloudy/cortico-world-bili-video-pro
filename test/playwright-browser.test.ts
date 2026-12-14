import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BILI_VIDEO_PRO_DEFAULTS, type BiliVideoProConfigSection } from '../src/config.ts'
import { CookieJar } from '../src/login.ts'
import { PlaywrightBrowser, callExpr, storedCookie } from '../src/playwright.ts'

/**
 * Playwright 引擎的单元测试：不启动真浏览器。
 * 纯函数直接测；需要页面状态的方法用假对象顶上（同 read-page.test.ts 的假浏览器做法）。
 */

function makeBrowser(): PlaywrightBrowser {
  const dir = mkdtempSync(join(tmpdir(), 'pw-test-'))
  return new PlaywrightBrowser({
    cfg: structuredClone(BILI_VIDEO_PRO_DEFAULTS) as BiliVideoProConfigSection,
    dataDir: dir,
    jar: new CookieJar(join(dir, 'cookies.json')),
    log: () => null,
    onNavigated: () => {},
    onLost: () => {},
    onDanmaku: () => {},
    onSubtitleTracks: () => {},
  })
}

interface FakePage {
  url(): string
  isClosed(): boolean
  on(): void
  mainFrame(): unknown
  setDefaultNavigationTimeout(): void
}

function fakePage(url: string): FakePage {
  return {
    url: () => url,
    isClosed: () => false,
    on: () => {},
    mainFrame: () => ({}),
    setDefaultNavigationTimeout: () => {},
  }
}

describe('callExpr', () => {
  it('内联 JSON 参数，无参数时直接调用', () => {
    expect(callExpr('(a, b) => a + b', 1, 'x')).toBe('((a, b) => a + b)(1, "x")')
    expect(callExpr('() => 1')).toBe('(() => 1)()')
  })

  it('undefined 参数写成 undefined，不丢位', () => {
    expect(callExpr('(a) => a', undefined)).toBe('((a) => a)(undefined)')
  })
})

describe('storedCookie', () => {
  it('域名补前导点，保留过期时间', () => {
    const c = storedCookie({ name: 'SESSDATA', value: 'v', domain: 'bilibili.com', path: '/', expires: 4102444800, httpOnly: true, secure: true })
    expect(c).toMatchObject({ name: 'SESSDATA', domain: '.bilibili.com', path: '/', httpOnly: true, secure: true, expires: 4102444800 })
  })

  it('会话 cookie（expires=-1）不带 expires', () => {
    const c = storedCookie({ name: 'a', value: 'b', domain: '.bilibili.com', path: '/', expires: -1, httpOnly: false, secure: false })
    expect(c?.expires).toBeUndefined()
  })

  it('缺 name/domain 的丢掉', () => {
    expect(storedCookie({ name: '', value: 'v', domain: '.bilibili.com', path: '/', expires: -1, httpOnly: false, secure: false })).toBeNull()
  })
})

describe('PlaywrightBrowser 页签接管', () => {
  it('followVideo 认最新创建的 BV 视频页', async () => {
    const browser = makeBrowser()
    const older = fakePage('https://www.bilibili.com/video/BV1aa411c7mD')
    const newer = fakePage('https://www.bilibili.com/video/BV1bb411c7mD')
    const other = fakePage('https://www.bilibili.com/')
    ;(browser as unknown as { context: unknown }).context = {
      pages: () => [older, other, newer],
      on: () => {},
    }
    expect(await browser.followVideo()).toBe('BV1bb411c7mD')
  })

  it('没有视频页时返回 null', async () => {
    const browser = makeBrowser()
    ;(browser as unknown as { context: unknown }).context = { pages: () => [fakePage('https://www.bilibili.com/')], on: () => {} }
    expect(await browser.followVideo()).toBeNull()
  })
})
