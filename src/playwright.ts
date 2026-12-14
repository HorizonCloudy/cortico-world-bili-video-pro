/**
 * The Playwright engine: one window from Chromium, Firefox or WebKit.
 *
 * Same Bilibili page and same tools as the Chrome engine, but the window is
 * driven through Playwright, so the "compatible" mode can run on every popular
 * browser. Network bodies, cookies and routing all go through Playwright's
 * cross-browser API instead of CDP.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Page, type Response, type Route } from 'playwright';
import { BrowserRefusal, freePort, type BrowserEngine, type ListEntry, type Playback, type Sample, type VideoInfo, type VideoBrowserOptions } from './browser.ts';
import { cookieHeaderFor as cookieHeader } from './http-read.ts';
import { decodeDanmakuSegment, parseSubtitle, type Danmaku, type SubtitleLine } from './danmaku.ts';
import { wantsCookieDomain, type StoredCookie } from './login.ts';
import {
  CLEAR_ENDED_SEEN,
  FETCH_SUBTITLE,
  IDENTITY,
  LIST_VIDEOS,
  LOOK_FRAME,
  MONTAGE,
  NUDGE_COMMENTS,
  PAUSE,
  PLAY,
  PLAYBACK,
  QUALITY_OPTIONS,
  READ_COMMENTS,
  REVEAL_VIDEO,
  SAMPLE_FRAME,
  SCROLL_SCREENS,
  SCROLL_TO_COMMENTS,
  SEEK,
  SET_AUTO_NEXT,
  SET_QUALITY,
  TOGGLE_WEB_FULLSCREEN,
  VIDEO_INFO,
} from './page-scripts.ts';
import { resolveBrowserExecutable } from './platform.ts';

const NAV_TIMEOUT_MS = 30_000;
const EVAL_TIMEOUT_MS = 10_000;
const OWN_NAV_WINDOW_MS = 6000;
const LAUNCH_TIMEOUT_MS = 30_000;

/** `(expr)(args…)` with JSON-inlined arguments, as the page-side scripts expect. */
export const callExpr = (expr: string, ...args: unknown[]): string =>
  `(${expr})(${args.map((a) => (a === undefined ? 'undefined' : JSON.stringify(a))).join(', ')})`;

type PwCookie = { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean };

export function storedCookie(c: PwCookie): StoredCookie | null {
  if (!c.name || !c.domain) return null;
  const expires = Number(c.expires) > 0 ? Number(c.expires) : undefined;
  return {
    name: c.name,
    value: c.value,
    domain: c.domain.startsWith('.') ? c.domain : `.${c.domain}`,
    path: c.path || '/',
    secure: c.secure !== false,
    httpOnly: c.httpOnly === true,
    ...(expires ? { expires } : {}),
  };
}

export class PlaywrightBrowser implements BrowserEngine {
  playerInfoCid = 0;
  private context: BrowserContext | null = null;
  /** Set only when attached over CDP (connectOverCDP gives a Browser). */
  private attached: Browser | null = null;
  private page: Page | null = null;
  private starting: Promise<Page> | null = null;
  private lastNavUrl = '';
  private lastNavAt = 0;
  private ownNavUntil = 0;
  private debugPort = 0;

  constructor(private readonly opts: VideoBrowserOptions) {}

  private get cfg() { return this.opts.cfg.browser; }

  get connected(): boolean { return this.context !== null; }

  cdpEndpoint(): string | null {
    if (this.cfg.cdpUrl) return this.cfg.cdpUrl;
    if (this.debugPort) return `http://127.0.0.1:${this.debugPort}`;
    return null;
  }

  async stop(): Promise<void> {
    const ctx = this.context;
    this.context = null;
    this.page = null;
    this.attached = null;
    this.debugPort = 0;
    if (ctx) await ctx.close().catch(() => {});
  }

  /* ---------- connection ---------- */

  private profileDir(): string {
    const fallback = join(this.opts.dataDir, 'bili-video-pro', 'playwright');
    const raw = String(this.cfg.profileDir ?? '').trim();
    const dir = raw ? (raw.match(/^[a-zA-Z]:[\\/]|^\//) ? raw : join(this.opts.dataDir, raw)) : fallback;
    try { mkdirSync(dir, { recursive: true }); return dir; } catch { return fallback; }
  }

  private browserType() {
    switch (this.cfg.playwrightBrowser) {
      case 'firefox': return firefox;
      case 'webkit': return webkit;
      default: return chromium;
    }
  }

  private isChromium(): boolean {
    return this.cfg.playwrightBrowser !== 'firefox' && this.cfg.playwrightBrowser !== 'webkit';
  }

  async ensure(): Promise<Page> {
    if (this.page && !this.page.isClosed() && this.context) return this.page;
    this.starting ??= this.open().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async open(): Promise<Page> {
    const type = this.browserType();
    const kind = this.cfg.playwrightBrowser;
    const profileDir = this.profileDir();
    if (this.cfg.cdpUrl && this.isChromium()) {
      this.attached = await chromium.connectOverCDP(this.cfg.cdpUrl);
      this.context = this.attached.contexts()[0] ?? await this.attached.newContext();
    } else if (this.cfg.cdpUrl) {
      throw new BrowserRefusal(`接管已开的浏览器只支持 chromium，当前是 ${kind}`);
    } else {
      const { windowWidth: w, windowHeight: h, windowLeft: x, windowTop: y } = this.cfg;
      if (this.isChromium()) {
        // Reopening after an abnormal close would restore the last tabs; drop the session files first.
        for (const rel of ['Default/Sessions/Last Session', 'Default/Sessions/Last Tabs', 'Default/Sessions/Session_'] as const) {
          const p = join(profileDir, rel);
          if (existsSync(p)) rmSync(p, { force: true, recursive: true });
        }
      }
      let executablePath: string | undefined;
      if (this.isChromium()) {
        try { executablePath = resolveBrowserExecutable(this.cfg.executableFile); } catch { executablePath = undefined; }
      }
      const args: string[] = [];
      if (this.isChromium()) {
        const port = await freePort();
        this.debugPort = port;
        args.push(
          `--remote-debugging-port=${port}`,
          '--autoplay-policy=no-user-gesture-required',
          '--disable-features=Translate',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding',
          '--disable-background-timer-throttling',
          `--window-size=${w},${h}`,
          ...(x || y ? [`--window-position=${x},${y}`] : []),
        );
      }
      this.context = await type.launchPersistentContext(profileDir, {
        headless: false,
        viewport: null,
        acceptDownloads: true,
        timeout: LAUNCH_TIMEOUT_MS,
        ...(this.isChromium() ? { executablePath, args } : {}),
      }).catch((err: Error) => {
        throw new BrowserRefusal(`浏览器没起来（${kind}）：${err.message.split('\n')[0]}`);
      });
    }
    const context = this.context;
    const pages = context.pages();
    const page = pages[0] ?? await context.newPage();
    for (const extra of pages.slice(1)) await extra.close().catch(() => {});
    await this.attach(page);
    this.page = page;
    return page;
  }

  private async attach(page: Page): Promise<void> {
    page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
    page.on('dialog', (d) => { void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {}); });
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      const url = frame.url();
      const byWorld = Date.now() < this.ownNavUntil;
      if (url === this.lastNavUrl && Date.now() - this.lastNavAt < 10_000) return;
      this.lastNavUrl = url;
      this.lastNavAt = Date.now();
      this.opts.onNavigated(url, byWorld);
    });
    page.on('response', (resp) => this.onResponse(resp));
    const upos = this.cfg.uposHost.trim();
    if (upos) {
      await page.route(/upos-[^/]*\.bilivideo\.com/, (route: Route) => {
        let url = route.request().url();
        try { const u = new URL(url); u.host = upos; url = u.toString(); } catch { /* leave as is */ }
        void route.continue({ url }).catch(() => {});
      }).catch(() => {});
    }
  }

  private onResponse(resp: Response): void {
    const url = resp.url();
    if (!/seg\.so/.test(url) && !/\/x\/player\/(wbi\/)?v2\?/.test(url)) return;
    void resp.body().then((buf) => this.onBody(url, buf)).catch(() => {});
  }

  private onBody(url: string, buf: Buffer): void {
    if (/seg\.so/.test(url)) {
      const list = decodeDanmakuSegment(buf);
      if (list.length) this.opts.onDanmaku(list);
      return;
    }
    try {
      const j = JSON.parse(buf.toString('utf8')) as { data?: { subtitle?: { subtitles?: Array<{ lan?: string; lan_doc?: string; subtitle_url?: string }> } } };
      const cid = Number(new URL(url).searchParams.get('cid') ?? 0);
      this.playerInfoCid = cid;
      const tracks = (j.data?.subtitle?.subtitles ?? [])
        .filter((s) => s.subtitle_url)
        .map((s) => ({ lan: s.lan ?? '', label: s.lan_doc ?? s.lan ?? '', url: s.subtitle_url!.startsWith('//') ? `https:${s.subtitle_url}` : s.subtitle_url! }));
      this.opts.onSubtitleTracks(cid, tracks);
    } catch { /* not the shape we read */ }
  }

  /* ---------- navigation ---------- */

  async goto(url: string): Promise<void> {
    const page = await this.ensure();
    await this.syncCookies().catch(() => {});
    this.ownNavUntil = Date.now() + OWN_NAV_WINDOW_MS;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    } catch (err) {
      throw new BrowserRefusal(`打不开 ${url}:${(err as Error).message.split('\n')[0]}`);
    } finally {
      this.ownNavUntil = Math.max(this.ownNavUntil, Date.now() + 2000);
    }
  }

  url(): string {
    return this.page?.url() ?? '';
  }

  /* ---------- cookies ---------- */

  private async allCookies(): Promise<StoredCookie[]> {
    const context = this.context;
    if (!context) return [];
    return (await context.cookies().catch(() => []))
      .map((c) => storedCookie(c as unknown as PwCookie))
      .filter((c): c is StoredCookie => c !== null);
  }

  private async syncCookies(): Promise<void> {
    const fromBrowser = await this.allCookies();
    if (fromBrowser.length) this.opts.jar.merge(fromBrowser);
    await this.injectJar();
  }

  private async injectJar(): Promise<void> {
    const context = this.context;
    if (!context) return;
    const cookies = this.opts.jar.load()
      .filter((c) => c?.name && c?.value && c?.domain)
      .map((c) => ({
        name: String(c.name),
        value: String(c.value),
        domain: String(c.domain),
        path: String(c.path || '/'),
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        ...(Number(c.expires) > 0 ? { expires: Number(c.expires) } : {}),
      }));
    if (cookies.length) await context.addCookies(cookies).catch(() => {});
  }

  async harvestCookies(allowDomains: readonly string[] = []): Promise<StoredCookie[]> {
    return (await this.allCookies()).filter((c) => wantsCookieDomain(c.domain, allowDomains));
  }

  async applyJar(): Promise<void> {
    await this.injectJar().catch(() => {});
  }

  async clearCookies(): Promise<void> {
    const context = this.context;
    if (!context) return;
    for (const c of await this.harvestCookies().catch(() => [])) {
      await context.clearCookies({ name: c.name, domain: c.domain, path: c.path }).catch(() => {});
    }
  }

  async cookieHeaderFor(url: string): Promise<string> {
    if (!this.context) return '';
    return cookieHeader(await this.allCookies() as unknown as Parameters<typeof cookieHeader>[0], url);
  }

  /* ---------- tabs ---------- */

  async followVideo(): Promise<string | null> {
    const context = this.context;
    if (!context) return null;
    const found = context.pages()
      .map((p) => ({ page: p, bvid: p.url().match(/\/video\/(BV[0-9A-Za-z]{10})/)?.[1] ?? null }))
      .filter((x): x is { page: Page; bvid: string } => Boolean(x.bvid));
    if (!found.length) return null;
    const newest = found[found.length - 1]!;
    if (this.page !== newest.page) {
      this.page = newest.page;
      await this.attach(newest.page);
    }
    return newest.bvid;
  }

  /* ---------- evaluation ---------- */

  private async withDeadline<T>(p: Promise<T>, what: string, ms = EVAL_TIMEOUT_MS): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new BrowserRefusal(`${what}:页面 ${ms / 1000} 秒没有应答`)), ms); });
    try { return await Promise.race([p, deadline]); } finally { if (timer) clearTimeout(timer); }
  }

  private async evalExpr<T>(expr: string, what = '执行页面脚本'): Promise<T> {
    const page = await this.ensure();
    return this.withDeadline(page.evaluate(expr) as Promise<T>, what);
  }

  /* ---------- the video page ---------- */

  async waitForVideo(ms = 15_000): Promise<boolean> {
    const page = await this.ensure();
    return page.waitForSelector('video', { timeout: ms }).then(() => true).catch(() => false);
  }

  videoInfo(): Promise<VideoInfo | null> {
    return this.evalExpr<VideoInfo | null>(callExpr(VIDEO_INFO)).catch(() => null);
  }

  playback(): Promise<Playback | null> {
    if (!this.page || this.page.isClosed()) return Promise.resolve(null);
    return this.evalExpr<Playback | null>(callExpr(PLAYBACK)).catch(() => null);
  }

  qualityOptions(): Promise<Array<{ label: string; active: boolean }>> {
    return this.evalExpr<Array<{ label: string; active: boolean }>>(callExpr(QUALITY_OPTIONS)).catch(() => []);
  }

  setQuality(want: string): Promise<boolean> {
    return this.evalExpr<boolean>(callExpr(SET_QUALITY, want), '切换画质').catch(() => false);
  }

  async setWebFullscreen(on: boolean): Promise<void> {
    const now = (await this.playback())?.webFullscreen ?? false;
    if (now === on) return;
    await this.evalExpr(callExpr(TOGGLE_WEB_FULLSCREEN), '网页全屏').catch(() => {});
  }

  async play(fromSec?: number): Promise<void> {
    await this.evalExpr(callExpr(PLAY, fromSec), '播放');
  }

  async pause(): Promise<void> {
    await this.evalExpr(callExpr(PAUSE), '暂停').catch(() => {});
  }

  clearEndedSeen(): void {
    void this.evalExpr(callExpr(CLEAR_ENDED_SEEN)).catch(() => {});
  }

  setAutoNext(off: boolean): Promise<{ ok: boolean; message: string }> {
    return this.evalExpr<{ ok: boolean; message: string }>(callExpr(SET_AUTO_NEXT, off), '自动连播开关').catch((err) => ({ ok: false, message: String((err as Error).message).slice(0, 80) }));
  }

  async seek(sec: number): Promise<void> {
    await this.evalExpr(callExpr(SEEK, sec), '跳转').catch(() => {});
  }

  sample(cellLong: number, cellShort: number, quality: number): Promise<Sample | null> {
    return this.evalExpr<Sample | null>(callExpr(SAMPLE_FRAME, cellLong, cellShort, quality)).catch(() => null);
  }

  frame(maxW: number, maxH: number, quality: number, region?: { x: number; y: number; width: number; height: number }): Promise<{ jpeg: string; width: number; height: number; t: number } | null> {
    return this.evalExpr<{ jpeg: string; width: number; height: number; t: number } | null>(callExpr(LOOK_FRAME, maxW, maxH, quality, region ?? null)).catch(() => null);
  }

  montage(cells: readonly string[], cols: number, rows: number, cellW: number, cellH: number, quality: number, labels: readonly string[] = []): Promise<{ jpeg: string; failedCells: number } | null> {
    return this.evalExpr<{ data: string; failed: number } | null>(callExpr(MONTAGE, [cells, cols, rows, cellW, cellH, quality, labels]), '拼图')
      .then((out) => (out && out.data && out.data.length >= 100 ? { jpeg: out.data, failedCells: out.failed } : null))
      .catch(() => null);
  }

  async fetchSubtitle(url: string): Promise<SubtitleLine[]> {
    const json = await this.evalExpr<unknown>(callExpr(FETCH_SUBTITLE, url)).catch(() => null);
    return parseSubtitle(json);
  }

  async screenshot(quality: number): Promise<{ jpeg: Uint8Array; title: string; url: string }> {
    const page = await this.ensure();
    const jpeg = await page.screenshot({ type: 'jpeg', quality: Math.round(quality * 100) });
    return { jpeg, title: await page.title().catch(() => ''), url: page.url() };
  }

  scrollScreens(n: number): Promise<{ y: number; height: number }> {
    return this.evalExpr<{ y: number; height: number }>(callExpr(SCROLL_SCREENS, n)).catch(() => ({ y: 0, height: 0 }));
  }

  listVideos(opts: { within?: string; exclude?: string; max: number }): Promise<ListEntry[]> {
    return this.evalExpr<ListEntry[]>(callExpr(LIST_VIDEOS, opts.within ?? '', opts.exclude ?? '', opts.max)).catch(() => []);
  }

  async revealVideo(bvid: string): Promise<boolean> {
    const shown = await this.evalExpr<boolean>(callExpr(REVEAL_VIDEO, bvid)).catch(() => false);
    if (shown) await new Promise((r) => setTimeout(r, 900));
    return shown;
  }

  async readComments(count: number): Promise<Array<{ user: string; likes: string; text: string }>> {
    await this.evalExpr(callExpr(SCROLL_TO_COMMENTS)).catch(() => {});
    let out: Array<{ user: string; likes: string; text: string }> = [];
    for (let i = 0; i < 15 && !out.length; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      await this.evalExpr(callExpr(NUDGE_COMMENTS)).catch(() => {});
      out = await this.evalExpr<typeof out>(callExpr(READ_COMMENTS, count)).catch(() => []);
    }
    return out;
  }

  identity(): Promise<{ isLogin: boolean; uname?: string }> {
    return this.evalExpr<{ isLogin: boolean; uname?: string }>(callExpr(IDENTITY)).catch(() => ({ isLogin: false }));
  }

  /* ---------- read-page contexts ---------- */

  async createBrowserContext(): Promise<ReadPageContext> {
    await this.ensure();
    const browser = this.context?.browser();
    if (!browser) throw new BrowserRefusal('这个浏览器开不了临时的隐身窗口，读不了网页');
    const ctx = await browser.newContext();
    return new PlaywrightContextCompat(ctx) as unknown as ReadPageContext;
  }

  async defaultBrowserContext(): Promise<ReadPageContext> {
    await this.ensure();
    const context = this.context;
    if (!context) throw new BrowserRefusal('浏览器没有连上，读不了网页');
    return new PlaywrightContextCompat(context, false) as unknown as ReadPageContext;
  }
}

/** What read-page receives from BrowserEngine's context methods. */
type ReadPageContext = Awaited<ReturnType<BrowserEngine['createBrowserContext']>>;

/* ------------------------------------------------------------------ */
/* read-page compatibility shim                                        */
/* ------------------------------------------------------------------ */

/**
 * read-page was written against puppeteer's Page. Playwright's Page covers
 * most of it; the missing pieces (request interception) are translated here so
 * the SSRF guard in read-page.ts keeps running unchanged against every request.
 */
class PlaywrightContextCompat {
  constructor(private readonly ctx: BrowserContext, private readonly ownsContext = true) {}

  async newPage(): Promise<unknown> {
    return new PlaywrightPageCompat(await this.ctx.newPage());
  }

  async close(): Promise<void> {
    if (this.ownsContext) await this.ctx.close().catch(() => {});
  }
}

interface CompatRequest {
  resourceType(): string;
  url(): string;
  isNavigationRequest(): boolean;
  frame(): unknown;
  continue(): Promise<void>;
  abort(reason?: string): Promise<void>;
}

class PlaywrightPageCompat {
  private requestHandler: ((req: CompatRequest) => void) | null = null;
  private routed = false;

  constructor(private readonly page: Page) {}

  setDefaultTimeout(ms: number): void { this.page.setDefaultTimeout(ms); }

  setDefaultNavigationTimeout(ms: number): void { this.page.setDefaultNavigationTimeout(ms); }

  async setRequestInterception(on: boolean): Promise<void> {
    if (!on || this.routed) return;
    this.routed = true;
    await this.page.route('**/*', (route) => this.onRoute(route));
  }

  on(event: string, cb: (req: CompatRequest) => void): void {
    if (event === 'request') this.requestHandler = cb;
  }

  private onRoute(route: Route): void {
    const handler = this.requestHandler;
    if (!handler) { void route.continue().catch(() => {}); return; }
    const request = route.request();
    const compat: CompatRequest = {
      resourceType: () => request.resourceType(),
      url: () => request.url(),
      isNavigationRequest: () => request.isNavigationRequest(),
      frame: () => request.frame(),
      continue: () => route.continue().catch(() => {}),
      abort: () => route.abort().catch(() => {}),
    };
    try { handler(compat); } catch { void route.abort().catch(() => {}); }
  }

  mainFrame(): unknown { return this.page.mainFrame(); }

  async goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<{ status(): number } | null> {
    const resp = await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: opts?.timeout });
    return resp ? { status: () => resp.status() } : null;
  }

  async waitForSelector(selector: string, opts?: { timeout?: number }): Promise<unknown> {
    return this.page.waitForSelector(selector, { timeout: opts?.timeout });
  }

  async waitForNetworkIdle(opts?: { idleTime?: number; timeout?: number }): Promise<void> {
    await this.page.waitForLoadState('networkidle', { timeout: opts?.timeout }).catch(() => {});
  }

  url(): string { return this.page.url(); }

  async evaluate(expr: unknown): Promise<unknown> {
    return this.page.evaluate(expr as string);
  }

  async screenshot(opts?: Record<string, unknown>): Promise<Buffer> {
    return this.page.screenshot(opts as Parameters<Page['screenshot']>[0]);
  }

  async $(selector: string): Promise<{ screenshot(opts?: Record<string, unknown>): Promise<Buffer> } | null> {
    const handle = await this.page.$(selector);
    if (!handle) return null;
    return { screenshot: (opts?: Record<string, unknown>) => handle.screenshot(opts as Parameters<typeof handle.screenshot>[0]) };
  }

  isClosed(): boolean { return this.page.isClosed(); }

  async close(): Promise<void> { await this.page.close().catch(() => {}); }
}
