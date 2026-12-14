/**
 * The browser window the audience sees: one Chrome or Edge driven over the DevTools protocol,
 * launched here with its own profile (or attached through `browser.cdpUrl`), signed in by the
 * cookies in the jar, kept on bilibili. The World reads the page the way a viewer sees it: the
 * video element for frames, the page's own danmaku and subtitle responses, the DOM for lists.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import puppeteer, { type Browser, type BrowserContext, type CDPSession, type Page } from 'puppeteer-core';
import type { Logger } from 'cortico/core/types.ts';
import type { BiliVideoProConfigSection } from './config.ts';
import { cookieFromDevtools, cookieFromDevtoolsAny, type CookieJar, type StoredCookie } from './login.ts';
import { decodeDanmakuSegment, parseSubtitle, type Danmaku, type SubtitleLine } from './danmaku.ts';
import { cookieHeaderFor as cookieHeader } from './http-read.ts';
import { LOOK_FRAME, READ_COMMENTS, SAMPLE_FRAME } from './page-scripts.ts';
import { resolveBrowserExecutable } from './platform.ts';

const NAV_TIMEOUT_MS = 30_000;
/** How long after a World goto main-frame navigations still count as the World's. */
const OWN_NAV_WINDOW_MS = 6000;
const EVAL_TIMEOUT_MS = 10_000;
/** How much of a spawned browser's stderr the log keeps. */
const STDERR_TAIL = 4096;
/** How long a spawned browser gets to open its DevTools endpoint. */
const LAUNCH_TIMEOUT_MS = 20_000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** The call cannot be carried out for a reason the model should read. */
export class BrowserRefusal extends Error {}

export interface VideoInfo {
  bvid: string;
  aid: number;
  cid: number;
  title: string;
  owner: string;
  /** Seconds, the current part. */
  duration: number;
  /** 1-based current part. */
  p: number;
  parts: Array<{ p: number; title: string; duration: number }>;
  desc: string;
  views: number;
  /** Chapters the uploader marked, seconds. */
  chapters: Array<{ from: number; to: number; title: string }>;
}

export interface Playback {
  t: number;
  duration: number;
  paused: boolean;
  ended: boolean;
  /** true once this video fired `ended` since the last consume——连播切走后标记仍在，1 秒轮询不会错过。 */
  endedSeen: boolean;
  /** 0–4 as `HTMLMediaElement.readyState`. */
  readyState: number;
  /** End of the buffered range that holds the current time, seconds; 0 when none. */
  bufferedEnd: number;
  width: number;
  height: number;
  webFullscreen: boolean;
  /** The player's quality label as shown in its control bar, empty when unreadable. */
  quality: string;
}

export interface Sample {
  t: number;
  jpeg: string;
  /** 64×36 luma of the cropped picture. */
  gray: number[];
  /** Cell size the JPEG was drawn at: the long and short sides turned to the picture's orientation. */
  w: number;
  h: number;
  /** Picture region of the video frame after black bars were cut, video pixels. */
  crop: { x: number; y: number; w: number; h: number };
}

export interface ListEntry {
  n: number;
  bvid: string;
  url: string;
  text: string;
}

export interface SubtitleTrack {
  lan: string;
  label: string;
  url: string;
}

export interface VideoBrowserOptions {
  cfg: BiliVideoProConfigSection;
  dataDir: string;
  jar: CookieJar;
  log: () => Logger | null;
  /** The main frame navigated; `byWorld` is true when a World tool asked for it. */
  onNavigated: (url: string, byWorld: boolean) => void;
  /** The browser went away without `stop()`: window closed by hand, process gone. */
  onLost: () => void;
  onDanmaku: (list: Danmaku[]) => void;
  onSubtitleTracks: (cid: number, tracks: SubtitleTrack[]) => void;
}

/**
 * What the World and read-page need from a browser window, independent of the
 * engine that drives it: Chrome/Edge over CDP (VideoBrowser) or ego lite through
 * its agent CLI (EgoVideoBrowser in ego.ts).
 */
export interface BrowserEngine {
  readonly connected: boolean;
  /** cid of the latest player-info response the page received. */
  playerInfoCid: number;
  stop(): Promise<void>;
  goto(url: string): Promise<void>;
  url(): string;
  followVideo(): Promise<string | null>;
  harvestCookies(allowDomains?: readonly string[]): Promise<StoredCookie[]>;
  applyJar(): Promise<void>;
  clearCookies(): Promise<void>;
  waitForVideo(ms?: number): Promise<boolean>;
  videoInfo(): Promise<VideoInfo | null>;
  playback(): Promise<Playback | null>;
  qualityOptions(): Promise<Array<{ label: string; active: boolean }>>;
  setQuality(want: string): Promise<boolean>;
  setWebFullscreen(on: boolean): Promise<void>;
  play(fromSec?: number): Promise<void>;
  pause(): Promise<void>;
  clearEndedSeen(): void;
  setAutoNext(off: boolean): Promise<{ ok: boolean; message: string }>;
  seek(sec: number): Promise<void>;
  sample(cellLong: number, cellShort: number, quality: number): Promise<Sample | null>;
  frame(maxW: number, maxH: number, quality: number, region?: { x: number; y: number; width: number; height: number }): Promise<{ jpeg: string; width: number; height: number; t: number } | null>;
  montage(cells: readonly string[], cols: number, rows: number, cellW: number, cellH: number, quality: number): Promise<{ jpeg: string; failedCells: number } | null>;
  fetchSubtitle(url: string): Promise<SubtitleLine[]>;
  screenshot(quality: number): Promise<{ jpeg: Uint8Array; title: string; url: string }>;
  scrollScreens(n: number): Promise<{ y: number; height: number }>;
  listVideos(opts: { within?: string; exclude?: string; max: number }): Promise<ListEntry[]>;
  revealVideo(bvid: string): Promise<boolean>;
  readComments(count: number): Promise<Array<{ user: string; likes: string; text: string }>>;
  cookieHeaderFor(url: string): Promise<string>;
  createBrowserContext(): Promise<BrowserContext>;
  defaultBrowserContext(): Promise<BrowserContext>;
  /** CDP address of the window when the engine has one (agent tools can attach to it). */
  cdpEndpoint?(): string | null;
}

export class VideoBrowser implements BrowserEngine {
  private browser: Browser | null = null;
  private launched = false;
  /** The browser process when launched here. */
  private process: ChildProcess | null = null;
  private page: Page | null = null;
  private cdp: CDPSession | null = null;
  private starting: Promise<Page> | null = null;
  /** Main-frame navigations before this instant were asked for by a World tool. */
  private ownNavUntil = 0;
  private lastNavUrl = '';
  private lastNavAt = 0;
  /** cid of the latest player-info response the page received (subtitle list comes with it). */
  playerInfoCid = 0;
  private readonly pendingBodies = new Map<string, string>();
  /** Debugging port of the window launched here (0 when attached by cdpUrl or not running). */
  private debugPort = 0;

  constructor(private readonly opts: VideoBrowserOptions) {}

  private get cfg() { return this.opts.cfg.browser; }

  get connected(): boolean { return this.browser?.connected === true; }

  cdpEndpoint(): string | null {
    if (this.cfg.cdpUrl) return this.cfg.cdpUrl;
    return this.debugPort ? `http://127.0.0.1:${this.debugPort}` : null;
  }

  async stop(): Promise<void> {
    const b = this.browser;
    const proc = this.process;
    this.browser = null;
    this.page = null;
    this.cdp = null;
    this.process = null;
    this.debugPort = 0;
    if (b) {
      if (this.launched) await b.close().catch(() => {});
      else await b.disconnect().catch(() => {});
    }
    if (proc && proc.exitCode === null) {
      const exited = new Promise<void>((r) => proc.once('exit', () => r()));
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
      if (proc.exitCode === null) proc.kill();
    }
  }

  /* ---------- connection ---------- */

  private executable(): string {
    // 2026-12-03：跨平台——win32/darwin/linux 候选路径与 .app 展开在 platform.ts（issue 反馈：mac 用户装不上）。
    try { return resolveBrowserExecutable(this.cfg.executableFile); }
    catch (err) { throw new BrowserRefusal((err as Error).message); }
  }

  /**
   * 2026-11-18（用户反馈）：Edge 136+ 拒绝在「默认配置」下开调试端口。
   * 以前这个值直接拼进 `--user-data-dir=`，填了相对路径（如 "nnnn…"）或不存在的目录时，
   * Edge 拿不到独立配置 → 退回默认配置 → 端口永远开不出来，表现就是「浏览器没起来」。
   * 现在：一律解析成绝对路径、把目录建出来；空值或明显无效时回退到数据目录下的默认位置。
   */
  private profileDir(): string {
    return resolveProfileDir(this.cfg.profileDir, this.opts.dataDir);
  }

  /** The page, launching or attaching the browser on first use. */
  async ensure(): Promise<Page> {
    if (this.page && !this.page.isClosed() && this.browser?.connected) return this.page;
    this.starting ??= this.open().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async open(): Promise<Page> {
    let browser: Browser;
    if (this.cfg.cdpUrl) {
      browser = await puppeteer.connect({ browserURL: this.cfg.cdpUrl, defaultViewport: null });
      this.launched = false;
    } else {
      // spawned here, not through puppeteer.launch: that path starts the process with
      // `windowsHide`, and on Windows Chrome then opens its window hidden; the audience needs it on screen
      const { windowWidth: w, windowHeight: h, windowLeft: x, windowTop: y } = this.cfg;
      const port = await freePort();
      this.debugPort = port;
      const profileDir = this.profileDir();
      const args = [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        '--no-first-run', '--no-default-browser-check', '--disable-infobars', '--hide-crash-restore-bubble',
        `--window-size=${w},${h}`, ...(x || y ? [`--window-position=${x},${y}`] : []),
        '--autoplay-policy=no-user-gesture-required', '--disable-features=Translate',
        '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
        'about:blank',
      ];
      const file = this.executable();
      const startedAt = Date.now();
      // 2026-12-06（用户实测）：窗口非正常关闭后，Chrome 会恢复上次标签页——重启后陪看窗口
      // 自己打开之前看过的视频。启动前把 profile 的会话恢复文件删掉，Chrome 就当上次正常退出。
      try {
        for (const rel of ['Default\\Sessions\\Last Session', 'Default\\Sessions\\Last Tabs', 'Default\\Sessions\\Session_'] as const) {
          const p = join(this.cfg.profileDir || join(this.opts.dataDir, 'bili-video-pro', 'browser'), rel);
          if (existsSync(p)) rmSync(p, { force: true, recursive: true });
        }
      } catch { /* 清不掉就让它恢复，不影响启动 */ }
      const proc = spawn(file, args, { windowsHide: false, detached: false, stdio: ['ignore', 'ignore', 'pipe'] });
      this.process = proc;
      // the browser reports a profile it cannot use or a port it cannot open on stderr
      let stderr = '';
      proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
      const launch = () => ({ file, args, aliveMs: Date.now() - startedAt, stderr: stderr.trim() || undefined });
      // 2026-11-18 修（别的机器实测）：Windows 上直接 spawn 的 msedge.exe 会在 fork 出真正
      // 浏览器进程后自己立刻退出（aliveMs≈250ms、exitCode 0），但带 --remote-debugging-port
      // 的浏览器其实起来了。原来 waitForDevtools 收到「首进程退出」就抛『浏览器进程已退出』，
      // 于是永远打不开窗口；系统方式（Start-Process/ShellExecute）启动则主进程不退出、正常。
      // 现在首进程退出只记一条日志、不再当作失败；是否成功只看调试端口能不能通，20 秒兜底。
      let launcherExited = false;
      proc.on('exit', (code) => {
        launcherExited = true;
        if (this.process === proc) this.process = null;
        this.opts.log()?.warn(`bili-video-pro browser launcher exited (${code})`, launch());
      });
      const browserURL = `http://127.0.0.1:${port}`;
      try {
        await waitForDevtools(browserURL, LAUNCH_TIMEOUT_MS, () => launcherExited);
        browser = await puppeteer.connect({ browserURL, defaultViewport: null });
      } catch (err) {
        proc.kill();
        this.process = null;
        this.opts.log()?.warn('bili-video-pro browser failed to start', { ...launch(), exitCode: proc.exitCode, err });
        throw new BrowserRefusal(`浏览器没起来:${(err as Error).message}`);
      }
      this.launched = true;
    }
    browser.on('disconnected', () => {
      if (this.browser !== browser) return;
      this.browser = null;
      this.page = null;
      this.cdp = null;
      this.opts.log()?.warn('bili-video-pro browser disconnected');
      this.opts.onLost();
    });
    this.browser = browser;
    const pages = (await browser.pages()).filter((p) => !p.url().startsWith('devtools://') && !p.isClosed());
    const page = pages[0] ?? await browser.newPage();
    for (const extra of pages.slice(1)) await extra.close().catch(() => {});
    await page.setUserAgent(UA).catch(() => {});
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
      // a goto fires several main-frame navigations (redirects, the page's own history writes);
      // everything inside the window after the World's goto is the World's
      const byWorld = Date.now() < this.ownNavUntil;
      if (url === this.lastNavUrl && Date.now() - this.lastNavAt < 10_000) return;
      this.lastNavUrl = url;
      this.lastNavAt = Date.now();
      this.opts.onNavigated(url, byWorld);
    });
    const cdp = await page.createCDPSession();
    await cdp.send('Network.enable');
    await this.syncCookies(cdp);
    const upos = this.cfg.uposHost.trim();
    if (upos) {
      // media segments are fetched from upos-*.bilivideo.com; redirect them to the configured mirror
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*://upos-*.bilivideo.com/*', requestStage: 'Request' }] });
      cdp.on('Fetch.requestPaused', (e) => {
        let url = e.request.url;
        try { const u = new URL(url); u.host = upos; url = u.toString(); } catch { /* leave as is */ }
        void cdp.send('Fetch.continueRequest', { requestId: e.requestId, url }).catch(() => {});
      });
    }
    cdp.on('Network.responseReceived', (e) => {
      const url = e.response.url;
      if (/seg\.so/.test(url) || /\/x\/player\/(wbi\/)?v2\?/.test(url)) this.pendingBodies.set(e.requestId, url);
    });
    cdp.on('Network.loadingFinished', (e) => {
      const url = this.pendingBodies.get(e.requestId);
      if (!url) return;
      this.pendingBodies.delete(e.requestId);
      void cdp.send('Network.getResponseBody', { requestId: e.requestId }).then((r) => this.onBody(url, r.body, r.base64Encoded)).catch(() => {});
    });
    this.cdp = cdp;
  }

  /**
   * 操作员可能在新页签里打开了视频：站内点推荐、自动连播、从首页点开都会这样。
   * 接管最新的视频页签并返回它的 BV 号；当前页已经是视频页就不动。没有视频页签返回 null。
   */
  async followVideo(): Promise<string | null> {
    const browser = this.browser;
    if (!browser?.connected) return null;
    const pages = (await browser.pages()).filter((p) => !p.isClosed());
    const found = pages
      .map((p) => ({ page: p, bvid: p.url().match(/\/video\/(BV[0-9A-Za-z]{10})/)?.[1] ?? null }))
      .filter((x): x is { page: Page; bvid: string } => Boolean(x.bvid));
    if (found.length === 0) return null;
    const newest = found[found.length - 1]!;
    if (this.page === newest.page) return newest.bvid;
    void this.cdp?.detach().catch(() => {});
    this.page = newest.page;
    await this.attach(newest.page);
    return newest.bvid;
  }

  private onBody(url: string, body: string, b64: boolean): void {
    if (/seg\.so/.test(url)) {
      if (!b64) return;
      const list = decodeDanmakuSegment(Buffer.from(body, 'base64'));
      if (list.length) this.opts.onDanmaku(list);
      return;
    }
    try {
      const j = JSON.parse(b64 ? Buffer.from(body, 'base64').toString('utf8') : body) as { data?: { subtitle?: { subtitles?: Array<{ lan?: string; lan_doc?: string; subtitle_url?: string }> } } };
      const cid = Number(new URL(url).searchParams.get('cid') ?? 0);
      this.playerInfoCid = cid;
      const tracks = (j.data?.subtitle?.subtitles ?? []).filter((s) => s.subtitle_url).map((s) => ({ lan: s.lan ?? '', label: s.lan_doc ?? s.lan ?? '', url: s.subtitle_url!.startsWith('//') ? `https:${s.subtitle_url}` : s.subtitle_url! }));
      this.opts.onSubtitleTracks(cid, tracks);
    } catch { /* not the shape we read */ }
  }

  /**
   * The Bilibili cookies the browser is actually carrying (httpOnly included), in the jar's
   * shape. This is how a sign-in the owner did in the window — or in an earlier run of the same
   * profile — reaches the HTTP paths that need it (subtitles, comments, inbox, sharing).
   * Empty when no browser is connected.
   */
  async harvestCookies(allowDomains: readonly string[] = []): Promise<StoredCookie[]> {
    const cdp = this.cdp;
    if (!cdp || !this.browser?.connected) return [];
    const all = await this.harvestFrom(cdp);
    // 2026-10-30：只留 bilibili 和 loginDomains 里的站。
    // 不筛的话会把 msn.cn / 网易云 / passport.baidu.com 这类无关登录态一起存进本地。
    const wants = (domain: string): boolean => {
      const host = domain.replace(/^\./, '').toLowerCase();
      if (/(^|\.)bilibili\.com$/.test(host)) return true;
      return allowDomains.some((d) => {
        const want = String(d).replace(/^\./, '').trim().toLowerCase();
        // 2026-10-30：父域也留（贴吧要 .baidu.com 的 BAIDUID，只留 tieba.baidu.com 会删掉登录态）
        return !!want && (host === want || host.endsWith('.' + want) || want.endsWith('.' + host));
      });
    };
    return all.filter((c) => wants(c.domain));
  }

  private async harvestFrom(cdp: CDPSession): Promise<StoredCookie[]> {
    try {
      const { cookies } = await cdp.send('Network.getAllCookies');
      const now = Date.now() / 1000;
      return cookies.map((c) => cookieFromDevtoolsAny(c, now)).filter((c): c is StoredCookie => c !== null);
    } catch {
      return [];
    }
  }

  /** Pushes the jar into the open window (after a QR sign-in) so both sides hold the same session. */
  async applyJar(): Promise<void> {
    if (this.cdp && this.browser?.connected) await this.injectCookies(this.cdp).catch(() => {});
  }

  /** Signs the window out of Bilibili only: other sites in the profile keep their cookies. */
  async clearCookies(): Promise<void> {
    const cdp = this.cdp;
    if (!cdp || !this.browser?.connected) return;
    const cookies = await this.harvestCookies().catch(() => []);
    for (const c of cookies) {
      await cdp.send('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path }).catch(() => {});
    }
  }

  /**
   * Reads the window's cookies back into the jar, then writes the jar out again: the profile may
   * already be signed in (this run or an earlier one), and a stale jar must not overwrite a
   * working sign-in in the window. The browser wins on conflicts.
   */
  private async syncCookies(cdp: CDPSession): Promise<void> {
    const fromBrowser = await this.harvestFrom(cdp);
    if (fromBrowser.length) this.opts.jar.merge(fromBrowser);
    await this.injectCookies(cdp);
  }

  /** Writes the jar into the browser; called on attach and again before each navigation the World makes.
   *
   * 2026-12-02（用户反馈 IndoorsmanYu：Network.setCookies: Invalid cookie fields，11-28 起复现）：
   * setCookies 是整批提交——cookies.json 里混进一条字段非法的（expires 非法/domain 空/值空），
   * 整批被 Chrome 拒收，浏览器起不来还看不出是哪条坏了。现在：
   *   ① 注入前逐条清洗，字段非法的丢弃并记日志；
   *   ② 逐条发送，单条失败不影响其余（坏 cookie 隔离，不再一颗老鼠屎坏一锅）。
   */
  private async injectCookies(cdp: CDPSession): Promise<void> {
    const cookies = this.opts.jar.load();
    if (!cookies.length) return;
    const valid: Array<{ name: string; value: string; domain: string; path: string; secure: boolean; httpOnly: boolean; expires?: number }> = [];
    for (const c of cookies) {
      if (!c?.name || !c?.value) { this.opts.log()?.warn(`cookie 缺 name/value，跳过：${String(c?.name)}`); continue; }
      if (!c?.domain) { this.opts.log()?.warn(`cookie 缺 domain，跳过：${c.name}`); continue; }
      const expires = c.expires ? Number(c.expires) : 0;
      if (c.expires && (!Number.isFinite(expires) || expires <= 0)) { this.opts.log()?.warn(`cookie expires 非法，跳过：${c.name}`); continue; }
      valid.push({
        name: String(c.name),
        value: String(c.value),
        domain: String(c.domain),
        path: String(c.path || '/'),
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        ...(c.expires ? { expires } : {}),
      });
    }
    for (const c of valid) {
      try {
        await cdp.send('Network.setCookies', { cookies: [c] });
      } catch (err) {
        this.opts.log()?.warn(`cookie 注入失败已跳过：${c.name}（${String((err as Error).message).slice(0, 80)}）`);
      }
    }
  }

  /* ---------- navigation ---------- */

  async goto(url: string): Promise<void> {
    const page = await this.ensure();
    if (this.cdp) await this.syncCookies(this.cdp).catch(() => {});
    this.ownNavUntil = Date.now() + OWN_NAV_WINDOW_MS;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
    } catch (err) {
      throw new BrowserRefusal(`打不开 ${url}:${(err as Error).message}`);
    }
    this.ownNavUntil = Date.now() + OWN_NAV_WINDOW_MS;
  }

  /** Runs a page function with a deadline; a page that stops answering fails the call instead of hanging it. */
  private async withDeadline<T>(p: Promise<T>, what: string, ms = EVAL_TIMEOUT_MS): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new BrowserRefusal(`${what}:页面 ${ms / 1000} 秒没有应答`)), ms); });
    try { return await Promise.race([p, deadline]); } finally { if (timer) clearTimeout(timer); }
  }

  url(): string { return this.page?.url() ?? ''; }

  /**
   * 读网页（`read-page.ts`）的入口：同一个浏览器进程里开一个独立的隐身上下文，不带登录 cookie，
   * 也不碰窗口里现成的页签。没开窗口时先把浏览器拉起来。调用方负责 `close()`。
   */
  async createBrowserContext(): Promise<BrowserContext> {
    await this.ensure();
    const browser = this.browser;
    if (!browser?.connected) throw new BrowserRefusal('浏览器没有连上，读不了网页');
    return browser.createBrowserContext();
  }

  /**
   * 读网页「带登录态」那一档：这个用户数据目录里的默认上下文，带着登录 cookie。
   * 调用方只该在里面新开页签、读完关页签；这个上下文是窗口本身，关掉整只浏览器就没了。
   */
  async defaultBrowserContext(): Promise<BrowserContext> {
    await this.ensure();
    const browser = this.browser;
    if (!browser?.connected) throw new BrowserRefusal('浏览器没有连上，读不了网页');
    const pages = (await browser.pages()).filter((p) => !p.isClosed() && !p.url().startsWith('devtools://'));
    const known = pages.find((p) => p === this.page) ?? pages[0];
    if (known) return known.browserContext();
    return browser.defaultBrowserContext();
  }

  /**
   * 这个地址在这只浏览器里会带上的 cookie。只读默认上下文的 cookie 仓库，
   * 不开页签、不拉窗口；浏览器没连上就返回空串。
   */
  async cookieHeaderFor(url: string): Promise<string> {
    const browser = this.browser;
    if (!browser?.connected) return '';
    try {
      return cookieHeader(await browser.defaultBrowserContext().cookies(), url);
    } catch {
      return '';
    }
  }

  /** Who the page thinks is signed in, from the page's own nav call. */
  async identity(): Promise<{ isLogin: boolean; uname?: string }> {
    const page = await this.ensure();
    return page.evaluate(async () => {
      const r = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' });
      const j = await r.json();
      return { isLogin: j?.data?.isLogin === true, uname: j?.data?.uname };
    }).catch(() => ({ isLogin: false }));
  }

  /* ---------- the video page ---------- */

  /** Waits for the player's video element after a navigation. */
  async waitForVideo(ms = 15_000): Promise<boolean> {
    const page = await this.ensure();
    return page.waitForSelector('video', { timeout: ms }).then(() => true).catch(() => false);
  }

  async videoInfo(): Promise<VideoInfo | null> {
    const page = await this.ensure();
    return page.evaluate(() => {
      const st = (window as unknown as { __INITIAL_STATE__?: Record<string, unknown> }).__INITIAL_STATE__;
      const v = st?.videoData as Record<string, unknown> | undefined;
      if (!v || typeof v.bvid !== 'string') return null;
      const p = Number(st?.p ?? 1) || 1;
      const pages = Array.isArray(v.pages) ? (v.pages as Array<Record<string, unknown>>) : [];
      const current = pages.find((x) => Number(x.page) === p) ?? pages[0];
      const owner = v.owner as Record<string, unknown> | undefined;
      const stat = v.stat as Record<string, unknown> | undefined;
      const chapters = Array.isArray(st?.viewPoints) ? (st!.viewPoints as Array<Record<string, unknown>>) : [];
      return {
        bvid: v.bvid as string,
        aid: Number(v.aid ?? 0),
        cid: Number(current?.cid ?? v.cid ?? 0),
        title: String(v.title ?? ''),
        owner: String(owner?.name ?? ''),
        duration: Number(current?.duration ?? v.duration ?? 0),
        p,
        parts: pages.map((x) => ({ p: Number(x.page), title: String(x.part ?? ''), duration: Number(x.duration ?? 0) })),
        desc: String(v.desc ?? ''),
        views: Number(stat?.view ?? 0),
        chapters: chapters.map((c) => ({ from: Number(c.from ?? 0), to: Number(c.to ?? 0), title: String(c.content ?? '') })),
      } satisfies VideoInfo;
    });
  }

  async playback(): Promise<Playback | null> {
    const page = this.page;
    if (!page || page.isClosed()) return null;
    return page.evaluate(() => {
      const v = document.querySelector('video');
      if (!v) return null;
      // 2026-12-06（用户实测：自动连播开着时 1 秒轮询撞不到 ended 窗口）：
      // 给 video 挂一次性 ended 监听，end 后置 window.__bvEnded——连播切走后标记还在，
      // 轮询读得到。世界层消费后清掉。
      const w = window as unknown as { __bvEndedHook?: HTMLVideoElement; __bvEnded?: boolean };
      if (w.__bvEndedHook !== v) {
        w.__bvEndedHook = v;
        v.addEventListener('ended', () => { w.__bvEnded = true; }, { once: true });
      }
      const endedSeen = Boolean(w.__bvEnded);
      const container = document.querySelector('.bpx-player-container');
      let bufferedEnd = 0;
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime - 0.5) bufferedEnd = v.buffered.end(i);
      }
      const quality = (document.querySelector('.bpx-player-ctrl-quality-result') as HTMLElement | null)?.innerText?.trim() ?? '';
      return { t: v.currentTime, duration: v.duration || 0, paused: v.paused, ended: v.ended, endedSeen, readyState: v.readyState, bufferedEnd, width: v.videoWidth, height: v.videoHeight, webFullscreen: container?.getAttribute('data-screen') === 'web', quality };
    }).catch(() => null);
  }

  /** The player's quality menu: labels in menu order, the active one marked. */
  async qualityOptions(): Promise<Array<{ label: string; active: boolean }>> {
    const page = await this.ensure();
    return page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('.bpx-player-ctrl-quality-menu-item')).map((el) => ({ label: el.innerText.replace(/\s+/g, ' ').trim(), active: el.classList.contains('bpx-state-active') })));
  }

  /** Clicks the quality menu item whose label contains `want` (the audience sees the menu flash); false when there is none. */
  async setQuality(want: string): Promise<boolean> {
    const page = await this.ensure();
    return this.withDeadline(page.evaluate((w) => {
      const items = Array.from(document.querySelectorAll<HTMLElement>('.bpx-player-ctrl-quality-menu-item'));
      const hit = items.find((el) => el.innerText.replace(/\s+/g, '').includes(w.replace(/\s+/g, '')));
      if (!hit) return false;
      hit.click();
      return true;
    }, want), '切换画质');
  }

  async setWebFullscreen(on: boolean): Promise<void> {
    const page = await this.ensure();
    const now = (await this.playback())?.webFullscreen ?? false;
    if (now === on) return;
    await this.withDeadline(page.evaluate(() => { (document.querySelector('.bpx-player-ctrl-web') as HTMLElement | null)?.click(); }), '网页全屏');
  }

  /** Starts playback; the play() promise is not awaited, the poll sees whether frames arrive. */
  async play(fromSec?: number): Promise<void> {
    const page = await this.ensure();
    await this.withDeadline(page.evaluate((from) => {
      const v = document.querySelector('video');
      if (!v) throw new Error('页面上没有播放器');
      if (typeof from === 'number') v.currentTime = from;
      void v.play().catch(() => {});
    }, fromSec), '播放');
  }

  async pause(): Promise<void> {
    const page = await this.ensure();
    await this.withDeadline(page.evaluate(() => { document.querySelector('video')?.pause(); }), '暂停');
  }

  /** 消费完 endedSeen 后清标记（世界层看完事件已发，别对同一个视频推两次）。 */
  clearEndedSeen(): void {
    void this.page?.evaluate(() => { delete (window as unknown as { __bvEnded?: boolean }).__bvEnded; }).catch(() => {});
  }

  /**
   * 2026-12-06（主人要的）：关掉 B 站的自动连播。双层策略：
   * ① UI 面板：点设置齿轮找文字含「连播/autoplay」的开关（B 站改版会变，失败不静默）；
   * ② localStorage 兜底：B 站播放器设置存在 `bilibili_player_settings`（JSON），改里面的
   *    连播字段后提示刷新页面生效——UI 找不到时走这条，肯定能写。
   */
  async setAutoNext(off: boolean): Promise<{ ok: boolean; message: string }> {
    const page = await this.ensure();
    return this.withDeadline(page.evaluate((wantOff) => {
      const player = document.querySelector('.bpx-player-container') ?? document.body;
      const gear = (player.querySelector('.bpx-player-ctrl-setting') ?? player.querySelector('[class*="ctrl-setting"]')) as HTMLElement | null;
      if (gear) {
        gear.click();
        const uiAttempt = new Promise<{ ok: boolean; message: string }>((resolve) => {
          let tries = 0;
          const timer = setInterval(() => {
            tries += 1;
            const items = Array.from(document.querySelectorAll('.bpx-player-setting-item, [class*="setting-item"], [class*="setting"] li'));
            const item = items.find((el) => /连播|autoplay/i.test(el.textContent ?? ''));
            if (item) {
              clearInterval(timer);
              const label = (item.querySelector('[class*="item-name"]') ?? item).textContent ?? '';
              const on = /开启/.test(item.textContent ?? '') || (item.querySelector('input[type="checkbox"]:checked') !== null);
              const changed = (wantOff && on) || (!wantOff && !on);
              if (changed) {
                const target = (item.querySelector('input[type="checkbox"]') ?? item.querySelector('[class*="item-right"]') ?? item) as HTMLElement;
                target.click();
              }
              gear.click();
              resolve({ ok: true, message: `设置面板：「${label.trim().slice(0, 12)}」原本${on ? '开着' : '关着'}，现在${wantOff ? '已关' : '已开'}。` });
            } else if (tries >= 8) {
              clearInterval(timer);
              resolve({ ok: false, message: '设置面板里没找到带「连播」的开关' });
            }
          }, 250);
        });
        return uiAttempt.then(async (r) => {
          if (r.ok) return r;
          // ② UI 找不到 → localStorage 兜底
          try {
            const raw = localStorage.getItem('bilibili_player_settings') ?? '{}';
            const cfg = JSON.parse(raw) as Record<string, unknown>;
            const video = (cfg.video ?? {}) as Record<string, unknown>;
            const was = video.autoplay;
            video.autoplay = wantOff;
            cfg.video = video;
            localStorage.setItem('bilibili_player_settings', JSON.stringify(cfg));
            return { ok: true, message: `设置面板没找到开关，改写了本地播放设置（连播原本${was === undefined ? '未知' : was ? '开着' : '关着'}→现在${wantOff ? '关' : '开'}）。刷新页面或下一个视频开始后生效。` };
          } catch (err) {
            return { ok: false, message: `面板没找到开关、本地设置也改不动：${String(err).slice(0, 60)}` };
          }
        });
      }
      // 连设置入口都没有：直接走 localStorage
      try {
        const raw = localStorage.getItem('bilibili_player_settings') ?? '{}';
        const cfg = JSON.parse(raw) as Record<string, unknown>;
        const video = (cfg.video ?? {}) as Record<string, unknown>;
        const was = video.autoplay;
        video.autoplay = wantOff;
        cfg.video = video;
        localStorage.setItem('bilibili_player_settings', JSON.stringify(cfg));
        return { ok: true, message: `改写了本地播放设置（连播原本${was === undefined ? '未知' : was ? '开着' : '关着'}→现在${wantOff ? '关' : '开'}）。刷新页面或下一个视频开始后生效。` };
      } catch (err) {
        return { ok: false, message: `没找到设置入口、本地设置也改不动：${String(err).slice(0, 60)}` };
      }
    }, off), '自动连播开关');
  }

  async seek(sec: number): Promise<void> {
    const page = await this.ensure();
    await this.withDeadline(page.evaluate((s) => { const v = document.querySelector('video'); if (v) v.currentTime = s; }, sec), '跳转');
  }

  /**
   * One frame of the video as a cell-sized JPEG plus a 64×36 luma map; null when the player is
   * not ready. Black bars (pillarbox or letterbox baked into the stream) are cut: a 96×54 probe
   * finds the columns and rows whose brightest pixel stays black, and the crop is the union of
   * the last four probes, so a dark scene does not shrink it and bars must hold ~2 s to do so.
   * The cell takes the picture's orientation: `cellLong`×`cellShort` for landscape, turned for portrait.
   */
  async sample(cellLong: number, cellShort: number, quality: number): Promise<Sample | null> {
    // 2026-12-06（EEMPTY×108 根因）：target 被关（连播/切视频换标签）后 this.page 引用死了、
    // isClosed() 却可能仍为 false——evaluate 7ms 立即失败、capture/renderScene 全静默。
    // 走 ensure()：引用死了自动重连新页面，幂等（活着就直接返回）。
    const page = await this.ensure();
    if (!page) return null;
    return page.evaluate(`(${SAMPLE_FRAME})(${cellLong}, ${cellShort}, ${quality})`).catch(() => null) as Promise<Sample | null>;
  }

  /** The current frame at up to `maxW`×`maxH`, inside the detected crop, optionally a region of it in 0–1 fractions. */
  async frame(maxW: number, maxH: number, quality: number, region?: { x: number; y: number; width: number; height: number }): Promise<{ jpeg: string; width: number; height: number; t: number } | null> {
    const page = this.page;
    if (!page || page.isClosed()) return null;
    return page.evaluate(`(${LOOK_FRAME})(${maxW}, ${maxH}, ${quality}, ${JSON.stringify(region ?? null)})`).catch(() => null) as Promise<{ jpeg: string; width: number; height: number; t: number } | null>;
  }

  /**
   * Lays cell JPEGs into a row-major grid and returns the grid JPEG.
   *
   * 2026-12-06（用户反馈「拼图拼不起来」）：原来 onerror 静默吞掉——某格 decode 失败画布上
   * 就是黑格，全部失败时 toDataURL 还返回空串（truthy，world 层的 `if (!jpeg)` 拦不住），
   * 废图混进回执。现在：
   *   ① 单格 decode 失败重试一次（数据在内存里，重试零成本）；
   *   ② 返回带失败格数的对象，world 层按失败数分流（全失败不推、部分失败注明）；
   *   ③ 输出 <100 字节视为失败，空串拦死。
   */
  async montage(cells: readonly string[], cols: number, rows: number, cellW: number, cellH: number, quality: number): Promise<{ jpeg: string; failedCells: number } | null> {
    // 2026-12-06（EEMPTY×108 根因）：同 sample——page 死引用时走 ensure() 自动重连。
    const page = await this.ensure();
    if (!page) return null;
    // 2026-12-06 deep-night: locate EEMPTY - log cells count and first-cell length at entry
    this.opts.log()?.info(`bili-video-pro montage entry: cells=${cells.length} first=${cells[0]?.length ?? 0}`);
    // 2026-12-06：evaluate 体改为字符串模板（SAMPLE_FRAME 模式）——EEMPTY 真凶是 TS 编译器
    // 给 evaluate 回调里的内嵌函数插了 __name 辅助、页面上下文没有它，一执行就 ReferenceError。
    // 注意：puppeteer 的 evaluate 字符串形式不能带额外参数（后续参数被忽略）——
    // 参数必须 JSON 内联进表达式本体（SAMPLE_FRAME 的 cellLong 等就是这么内联的）。
    const argsJson = JSON.stringify([cells, cols, rows, cellW, cellH, quality]);
    const out = await page.evaluate(`(([jpegs, nc, nr, w, h, q]) => (async () => {
      const c = document.createElement('canvas');
      c.width = nc * w; c.height = nr * h;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, c.width, c.height);
      let failed = 0;
      const drawOne = (src, i) => new Promise((res) => {
        const im = new Image();
        im.onload = () => { ctx.drawImage(im, (i % nc) * w, Math.floor(i / nc) * h, w, h); res(true); };
        im.onerror = () => res(false);
        im.src = 'data:image/jpeg;base64,' + src;
      });
      await Promise.all(jpegs.map(async (src, i) => {
        const ok = await drawOne(src, i);
        if (!ok) {
          const ok2 = await drawOne(src, i);
          if (!ok2) failed += 1;
        }
      }));
      const data = c.toDataURL('image/jpeg', q).split(',')[1] || '';
      return { data, failed };
    })())(${argsJson})`).catch((err) => {
      this.opts.log()?.warn('bili-video-pro montage evaluate 异常', { message: String(err?.message ?? err).slice(0, 200) });
      return null;
    }) as { data: string; failed: number } | null;
    if (!out || !out.data || out.data.length < 100) return null;
    return { jpeg: out.data, failedCells: out.failed };
  }

  async fetchSubtitle(url: string): Promise<SubtitleLine[]> {
    const page = await this.ensure();
    // the subtitle CDN answers with a wildcard CORS origin, which a credentialed fetch rejects
    const json = await page.evaluate(async (u) => {
      for (const credentials of ['omit', 'include'] as const) {
        try {
          const r = await fetch(u, { credentials });
          if (r.ok) return await r.json();
        } catch { /* try the other mode */ }
      }
      return null;
    }, url).catch(() => null);
    return parseSubtitle(json);
  }

  /* ---------- the page as the audience sees it ---------- */

  async screenshot(quality: number): Promise<{ jpeg: Uint8Array; title: string; url: string }> {
    const page = await this.ensure();
    const jpeg = await page.screenshot({ type: 'jpeg', quality: Math.round(quality * 100), optimizeForSpeed: true });
    return { jpeg, title: await page.title().catch(() => ''), url: page.url() };
  }

  async scrollScreens(n: number): Promise<{ y: number; height: number }> {
    const page = await this.ensure();
    return page.evaluate((k) => {
      window.scrollBy({ top: k * window.innerHeight * 0.8, behavior: 'smooth' });
      return { y: Math.round(window.scrollY), height: Math.round(document.documentElement.scrollHeight) };
    }, n);
  }

  /** Video cards on the current page: every `/video/BV…` link, one entry per video, in page order. */
  async listVideos(opts: { within?: string; exclude?: string; max: number }): Promise<ListEntry[]> {
    const page = await this.ensure();
    return page.evaluate((within, exclude, max) => {
      const scope = (within && document.querySelector(within)) || document.body;
      const seen = new Set<string>();
      const out: Array<{ n: number; bvid: string; url: string; text: string }> = [];
      for (const a of Array.from(scope.querySelectorAll<HTMLAnchorElement>('a[href*="/video/BV"]'))) {
        const m = a.href.match(/\/video\/(BV[0-9A-Za-z]{10})/);
        if (!m || seen.has(m[1]) || m[1] === exclude) continue;
        const card = (a.closest('[class*="card"], li, .video-page-card-small, .bili-video-card') as HTMLElement | null) ?? a;
        const text = (card.innerText || a.title || a.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        seen.add(m[1]);
        out.push({ n: out.length + 1, bvid: m[1], url: `https://www.bilibili.com/video/${m[1]}`, text: text.slice(0, 160) });
        if (out.length >= max) break;
      }
      return out;
    }, opts.within ?? '', opts.exclude ?? '', opts.max);
  }

  /** Scrolls the card for `bvid` into view so the audience sees what is about to open. */
  async revealVideo(bvid: string): Promise<boolean> {
    const page = await this.ensure();
    const shown = await page.evaluate((id) => {
      const a = document.querySelector<HTMLAnchorElement>(`a[href*="/video/${id}"]`);
      if (!a) return false;
      (a.closest('[class*="card"], li') ?? a).scrollIntoView({ behavior: 'smooth', block: 'center' });
      return true;
    }, bvid);
    if (shown) await new Promise((r) => setTimeout(r, 900));
    return shown;
  }

  /** Scrolls to the comment section and reads loaded comments through the component's shadow roots. */
  async readComments(count: number): Promise<Array<{ user: string; likes: string; text: string }>> {
    const page = await this.ensure();
    await page.evaluate(() => { (document.querySelector('#comment, bili-comments, #commentapp') as HTMLElement | null)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
    // the component loads once it is in view; poll for it instead of guessing a delay
    // (a string, not a function: the TS loader wraps inner functions in helpers the page does not have)
    let out: Array<{ user: string; likes: string; text: string }> = [];
    for (let i = 0; i < 15 && !out.length; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      // the section loads on an intersection observer; keep nudging the scroll so it fires
      await page.evaluate(() => { (document.querySelector('#comment, bili-comments, #commentapp') as HTMLElement | null)?.scrollIntoView({ block: 'start' }); window.scrollBy(0, 80); }).catch(() => {});
      out = await page.evaluate(`(${READ_COMMENTS})(${count})`) as typeof out;
    }
    return out;
  }
}

/** A TCP port nothing listens on right now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('no port'))));
    });
  });
}

/**
 * 2026-11-18 用户反馈：「陪看打不开 B 站窗口」在那台机器上的真因是 Edge 136+ 不允许在
 * **默认配置**下开调试端口；而「浏览器资料目录」填成相对路径（如 `nnnn…`）时，Edge 拿不到
 * 独立配置，退回默认 → 端口永远开不出来。
 *
 * 这里保证一定给出一个**绝对路径**的独立配置目录，并把它建出来：
 *   · 空 → 数据目录下的默认位置
 *   · 相对路径 → 解析到数据目录下（不依赖进程当前目录，避免 Coo 换工作目录后漂走）
 *   · 建不出来 → 回退默认位置，绝不因为建目录失败而阻断启动
 * 导出是为了可测：这三种输入都要有确定的输出。
 */
export function resolveProfileDir(raw: string | undefined, dataDir: string): string {
  const fallback = join(dataDir, 'bili-video-pro', 'browser');
  const trimmed = String(raw ?? '').trim();
  let dir = fallback;
  if (trimmed) {
    const abs = isAbsolute(trimmed) ? trimmed : resolvePath(dataDir, trimmed);
    if (/^[a-zA-Z]:[\\/]|^\//.test(abs)) dir = abs;
  }
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    dir = fallback;
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      /* 交给 Edge 自己报错 */
    }
  }
  return dir;
}

/**
 * Polls the DevTools version endpoint until it answers or the deadline passes.
 * 2026-11-18：`gone`（启动器首进程已退出）不再是硬失败——Windows 上 Edge 会 fork 出真正
 * 的浏览器进程后让首进程立刻退出，端口其实能通。是否成功只认 /json/version 有没有回答；
 * 首进程退出只让超时信息更准确，不提前中止。这样既修了「打不开窗口」，又保留 20 秒兜底，
 * 真起不来时照样报错，不会无限等。
 */
export async function waitForDevtools(browserURL: string, timeoutMs: number, launcherExited: () => boolean): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${browserURL}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (launcherExited()) throw new Error(`浏览器启动进程已退出，且 ${timeoutMs / 1000} 秒内没有开出调试端口`);
  throw new Error(`${timeoutMs / 1000} 秒内没有开出调试端口`);
}

