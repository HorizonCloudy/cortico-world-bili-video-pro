import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BILI_VIDEO_PRO_DEFAULTS, type BiliVideoProConfigSection } from '../src/config.ts'
import { CookieJar } from '../src/login.ts'
import { BrowserRefusal, type VideoBrowserOptions } from '../src/browser.ts'
import { EgoVideoBrowser, resolveEgoCommand, type BridgeLike, type EgoBridgeOptions } from '../src/ego.ts'
import { PLAYBACK } from '../src/page-scripts.ts'

/**
 * ego 引擎的单元测试：桥接用假的，不启动真浏览器。
 * 断言的是「世界层的调用被翻译成什么 ego 命令」，真机行为靠冒烟验证。
 */

class FakeBridge implements BridgeLike {
  connected = true
  stopped = false
  readonly calls: Array<{ op: string; args: Record<string, unknown> }> = []
  readonly responses = new Map<string, unknown>()

  async start(): Promise<void> {}

  async call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ op, args })
    return (this.responses.has(op) ? this.responses.get(op) : null) as T
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.connected = false
  }

  last(op: string): { op: string; args: Record<string, unknown> } | undefined {
    return [...this.calls].reverse().find((c) => c.op === op)
  }
}

function makeBrowser(bridge: FakeBridge): { browser: EgoVideoBrowser; options: VideoBrowserOptions } {
  const dir = mkdtempSync(join(tmpdir(), 'ego-test-'))
  const options: VideoBrowserOptions = {
    cfg: structuredClone(BILI_VIDEO_PRO_DEFAULTS) as BiliVideoProConfigSection,
    dataDir: dir,
    jar: new CookieJar(join(dir, 'cookies.json')),
    log: () => null,
    onNavigated: () => {},
    onLost: () => {},
    onDanmaku: () => {},
    onSubtitleTracks: () => {},
  }
  const browser = new EgoVideoBrowser(options, (_opts: EgoBridgeOptions) => bridge)
  return { browser, options }
}

describe('EgoVideoBrowser 命令映射', () => {
  it('goto 发 goto 命令并记住地址', async () => {
    const bridge = new FakeBridge()
    bridge.responses.set('goto', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
    const { browser } = makeBrowser(bridge)
    await browser.goto('https://www.bilibili.com/video/BV1xx411c7mD')
    expect(bridge.last('goto')?.args.url).toBe('https://www.bilibili.com/video/BV1xx411c7mD')
    expect(browser.url()).toBe('https://www.bilibili.com/video/BV1xx411c7mD')
  })

  it('playback 用共享的页内脚本求值', async () => {
    const bridge = new FakeBridge()
    bridge.responses.set('evaluate', { t: 12, duration: 100, paused: false })
    const { browser } = makeBrowser(bridge)
    await browser.goto('https://www.bilibili.com/video/BV1xx411c7mD')
    const pb = await browser.playback()
    expect(pb?.t).toBe(12)
    expect(bridge.last('evaluate')?.args.expr).toBe(`(${PLAYBACK})()`)
  })

  it('setQuality 把画质名内联进表达式', async () => {
    const bridge = new FakeBridge()
    bridge.responses.set('evaluate', true)
    const { browser } = makeBrowser(bridge)
    await browser.setQuality('1080P 高码率')
    expect(String(bridge.last('evaluate')?.args.expr)).toContain('"1080P 高码率"')
  })

  it('followVideo 返回 BV 号并更新地址', async () => {
    const bridge = new FakeBridge()
    bridge.responses.set('followVideo', { bvid: 'BV1xx411c7mD', url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
    const { browser } = makeBrowser(bridge)
    await browser.goto('https://www.bilibili.com/video/BV1xx411c7mD')
    expect(await browser.followVideo()).toBe('BV1xx411c7mD')
    expect(browser.url()).toContain('BV1xx411c7mD')
  })

  it('harvestCookies 只留 B 站和白名单域名', async () => {
    const bridge = new FakeBridge()
    bridge.responses.set('cdp', {
      cookies: [
        { name: 'SESSDATA', value: 'x', domain: '.bilibili.com', path: '/', secure: true, httpOnly: true, expires: 4102444800 },
        { name: 'BAIDUID', value: 'y', domain: '.baidu.com', path: '/', secure: true, httpOnly: false, expires: 4102444800 },
        { name: 'OTHER', value: 'z', domain: '.example.com', path: '/', secure: true, httpOnly: false, expires: 4102444800 },
      ],
    })
    const { browser } = makeBrowser(bridge)
    await browser.goto('https://www.bilibili.com/')
    const got = await browser.harvestCookies(['tieba.baidu.com'])
    expect(got.map((c) => c.name).sort()).toEqual(['BAIDUID', 'SESSDATA'])
  })

  it('stop 结束常驻轮', async () => {
    const bridge = new FakeBridge()
    const { browser } = makeBrowser(bridge)
    await browser.goto('https://www.bilibili.com/')
    await browser.stop()
    expect(bridge.stopped).toBe(true)
  })

  it('createBrowserContext 明确拒绝而不是假装能开隐身窗口', async () => {
    const bridge = new FakeBridge()
    const { browser } = makeBrowser(bridge)
    await expect(browser.createBrowserContext()).rejects.toBeInstanceOf(BrowserRefusal)
  })
})

describe('resolveEgoCommand', () => {
  it('配置的值优先', () => {
    expect(resolveEgoCommand('D:\\ego\\ego-browser.exe', 'win32', { PATH: '' }, 'C:\\Users\\u')).toBe('D:\\ego\\ego-browser.exe')
  })

  it('win32：先查 PATH，再查安装目录', () => {
    const root = mkdtempSync(join(tmpdir(), 'ego-cmd-'))
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'ego-browser.exe'), '')
    expect(resolveEgoCommand('', 'win32', { PATH: bin }, root)).toBe(join(bin, 'ego-browser.exe'))
    // PATH 里没有时退回 ego 安装目录
    const install = join(root, '.local', 'share', 'ego', 'active_version_dir')
    mkdirSync(install, { recursive: true })
    writeFileSync(join(install, 'ego-browser.exe'), '')
    expect(resolveEgoCommand('', 'win32', { PATH: '' }, root)).toBe(join(install, 'ego-browser.exe'))
  })

  it('什么都没有时交给 PATH 报错', () => {
    const root = mkdtempSync(join(tmpdir(), 'ego-cmd-empty-'))
    expect(resolveEgoCommand('', 'win32', { PATH: '', ProgramFiles: join(root, 'PF'), LOCALAPPDATA: join(root, 'LAD') }, root)).toBe('ego-browser.exe')
  })
})
