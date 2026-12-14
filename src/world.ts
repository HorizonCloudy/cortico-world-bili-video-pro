/**
 * BiliVideoProWorld: a bilibili browser window as the stream picture. Two states the tools move
 * between: browsing (open pages, search, read lists and comments, scroll; nothing plays) and
 * watching (one video plays in web fullscreen and an observation event arrives every
 * `observe.minIntervalSec` or longer). An observation is a grid of frames picked from the samples
 * taken since the previous one (`capture.ts`), with the picture events, subtitle lines and the
 * video's own danmaku of that span in the text.
 *
 * The operator shares the window: a navigation or pause the World did not ask for is reported as
 * a `bili-video-pro.state` event and leaves playback where the operator put it.
 */
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import QRCode from 'qrcode';
import type { BlobInput, Logger, ToolDef, ToolOutcome, World, WorldWebUiDecl, WorldHost } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { nowIso } from 'cortico/core/util.ts';
import { BILI_VIDEO_PRO_CONFIG_GROUPS, BILI_VIDEO_PRO_ID, type BiliVideoProConfigSection } from './config.ts';
import { BILI_VIDEO_PRO_TOOL_DECLS } from './tools.ts';
import { ExtLog, type LogFields } from './log.ts';
import { checkForUpdate } from './update-check.ts';
import { SelfWatch } from './selfwatch.ts';
import { Share } from './share.ts';
import { Notifier } from './notify.ts';
import { BrowserRefusal, VideoBrowser, type BrowserEngine, type ListEntry, type Playback, type SubtitleTrack, type VideoInfo } from './browser.ts';
import { EgoVideoBrowser } from './ego.ts';
import { PlaywrightBrowser } from './playwright.ts';
import { runBrowserUseAgent } from './agent.ts';
import { readPage, resolveUseLogin, validatePublicUrl, type PageDigest } from './read-page.ts';
import { httpRead, type HttpDigest } from './http-read.ts';
import { downloadImages, MAX_TOTAL_IMAGE_BYTES } from './images.ts';
import { readInbox, renderInbox } from './inbox.ts';
import { listDmSessions, readDmMessages, renderDmList, renderDmMessages, sendDm } from './dm.ts';
import { CookieJar, QrLogin, type Identity } from './login.ts';
import { DanmakuPool, spread, subtitlesBetween, type Danmaku, type SubtitleLine } from './danmaku.ts';
import { cellSpans, describeEvents, dhash, gridFor, meanAbsDiff, renderStoryboard, selectFrames, type FrameMeta } from './capture.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
const HOME_URL = 'https://www.bilibili.com/';
const LOGIN_URL = 'https://passport.bilibili.com/login';
const POLL_MS = 1000;
/** Samples kept beyond the last observation, so a long model round still has material. */
const SAMPLE_CAP = 900;
const LIST_MAX = 20;

type Mode = 'idle' | 'browsing' | 'watching' | 'paused';
type Args = Record<string, unknown>;

/** 读页取图的额度；`null` 表示这次不取图。 */
interface PageImageOpts {
  maxImages: number;
  maxImageBytes: number;
}

interface StoredSample extends FrameMeta {
  jpeg: string;
  /** Cell size the JPEG was drawn at (portrait videos turn the cell). */
  w: number;
  h: number;
}

export interface BiliVideoProWorldOptions {
  cfg: BiliVideoProConfigSection;
  timezone: string;
  dataDir: string;
}

export class BiliVideoProWorld implements World {
  readonly id = BILI_VIDEO_PRO_ID;
  private readonly cfg: BiliVideoProConfigSection;
  private host: WorldHost | null = null;
  private log: Logger | null = null;
  private readonly jar: CookieJar;
  /** 本地巡检日志；只落盘，不上报。 */
  private readonly ext: ExtLog;
  private selfWatch: SelfWatch | null = null;
  private share: Share | null = null;
  /* dsh:share */
  private readonly qr: QrLogin;
  private readonly browser: BrowserEngine;
  private identity: Identity = { isLogin: false };
  /** SESSDATA the identity was read for; a different value means somebody signed in or out. */
  private sessdata = '';
  private lastHarvestAt = 0;
  private harvesting: Promise<void> | null = null;

  private mode: Mode = 'idle';
  private currentBvid: string | null = null;
  private video: VideoInfo | null = null;
  private readonly danmaku = new DanmakuPool();
  private subtitleTracks: SubtitleTrack[] = [];
  private subtitles: SubtitleLine[] = [];
  private subtitleLabel = '';
  private lastList: ListEntry[] = [];
  private startError: string | null = null;

  private samples: StoredSample[] = [];
  private prevGray: number[] | null = null;
  private prevMafd = 0;
  /** Operator pause/resume is reported once it has held for this many polls. */
  private pauseSeen = 0;
  private resumeSeen = 0;
  private lastObservedT = 0;
  private lastObservedAt = 0;
  private captureTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  /** 2026-11-27：主动互动提醒（回复/@/私信）的轮询定时器。 */
  private notifyTimer: ReturnType<typeof setInterval> | null = null;
  private notifier: Notifier | null = null;
  private observeTimer: ReturnType<typeof setTimeout> | null = null;
  private observeQueued = false;
  private lastPlayback: Playback | null = null;
  /** Playback changes the World itself asked for, so the poll does not report them as the operator's. */
  private ownChangeUntil = 0;
  private stalledSince = 0;
  private stallReported = false;
  private lastMontage: { jpeg: Buffer; at: string; cells: number } | null = null;
  /** 上一轮观察最新帧的 dHash——静帧判定用（用户反馈：播放中反复推相同拼图浪费 token）。 */
  private lastNewestHash: string | null = null;
  /** 看完流程去重：刚判完的 bvid + 时间戳（8 秒内同一视频不重复触发）。 */
  private justFinishedAt = 0;
  private justFinishedBvid = '';
  private lastSampleDiag = 0;
  /** 已观察覆盖到的最大视频时间戳——回放判定用（主人跳回旧片段再看时走省流档）。 */
  private maxObservedVideoT = 0;
  /** 已推送过字幕行的起始时间集合——回放时跳过重复字幕。 */
  private seenSubtitleFrom = new Set<number>();
  private sceneCount = 0;
  /** 正在把操作员点的播放接管成 watching,防 poll 重入。 */
  private adopting = false;
  /** 视频信息正在读的并发计数,0 = 空闲;>0 时别再并发一份。 */
  private loadingVideo = 0;
  /** 读网页失败后请主人帮忙的时间，按地址冷却，别一句话反复刷。 */
  private readonly readAsks = new Map<string, number>();

  constructor(private readonly opts: BiliVideoProWorldOptions) {
    this.cfg = opts.cfg;
    this.ext = new ExtLog({ dataDir: opts.dataDir, pkg: 'bili', timezone: opts.timezone });
    this.jar = new CookieJar(join(opts.dataDir, 'bili-video-pro', 'cookies.json'));
    this.qr = new QrLogin({
      jar: this.jar,
      onChange: (s) => {
        if (s.status !== 'authorized') return;
        void this.refreshIdentity();
        // 扫码拿到的 cookie 立刻推进窗口,别让下一轮回收用窗口里的旧值盖回去
        void this.browser.applyJar();
        this.lastHarvestAt = Date.now();
      },
    });
    const browserOpts = {
      cfg: opts.cfg,
      dataDir: opts.dataDir,
      jar: this.jar,
      log: () => this.log,
      onNavigated: (url: string, byWorld: boolean) => this.onNavigated(url, byWorld),
      onLost: () => this.onBrowserLost(),
      onDanmaku: (list: Danmaku[]) => { this.danmaku.add(list); },
      onSubtitleTracks: (cid: number, tracks: SubtitleTrack[]) => { if (!this.video || this.video.cid === cid) this.subtitleTracks = tracks; },
    };
    const engine = opts.cfg.browser.engine;
    this.browser = engine === 'ego'
      ? new EgoVideoBrowser(browserOpts)
      : engine === 'playwright'
        ? new PlaywrightBrowser(browserOpts)
        : new VideoBrowser(browserOpts);
  }

  /** 打一条巡检日志：开关和级别每次都从活配置读，改完立刻生效。 */
  private ev(f: LogFields): void {
    if (this.cfg.logs?.enabled === false) return;
    this.ext.minLevel = this.cfg.logs?.minLevel === 'error' ? 'error' : 'info';
    if (f.lvl === 'error') this.ext.error(f);
    else if (f.lvl === 'warn') this.ext.warn(f);
    else this.ext.info(f);
  }

  /* ---------- lifecycle ---------- */

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.log = host.log;
    this.selfWatch = new SelfWatch({
      cfg: this.opts.cfg,
      dataDir: this.opts.dataDir,
      log: host.log,
      ev: (f) => this.ev(f),
      cookie: () => this.jar.header(),
      push: async (event) => { await host.pushEvent(event, { trigger: 'flush' }); },
    });
    void this.selfWatch.start();
    this.share = new Share({
      cfg: { owner: this.opts.cfg.owner, share: this.opts.cfg.share },
      dataDir: this.opts.dataDir,
      cookie: () => this.jar.header(),
      log: host.log,
      ev: (f) => this.ev(f),
      timezone: this.opts.timezone,
    });
    this.startError = null;
    await this.refreshIdentity();
    // the browser window is opened on purpose: from the WebUI, by the bot's tool, or by the first page tool
    this.pollTimer = setInterval(() => { void this.poll(); }, POLL_MS);
    this.pollTimer.unref?.();
    // 2026-12-02：主动提醒默认关（inbox.notify），开了才轮询；间隔 5-10 分钟。
    if (this.cfg.inbox?.enabled !== false && this.cfg.inbox?.notify === true) {
      const minutes = clampInt(this.cfg.inbox?.notifyMinutes, 10, 5, 10);
      this.notifier = new Notifier({
        jar: this.jar,
        dataDir: this.opts.dataDir,
        timeoutMs: clampInt(this.cfg.inbox?.timeoutMs, 15000, 2000, 60000),
        ev: (f) => this.ev(f),
        push: async (event) => { await host.pushEvent(event as any, { trigger: 'flush' }); },
        styleHint: this.cfg.share?.replyStyleHint,
      });
      this.notifyTimer = setInterval(() => { void this.notifier?.run(); }, minutes * 60_000);
      this.notifyTimer.unref?.();
    }
    // 2026-12-08：版本更新提醒——启动 30 秒后查一次 registry，
    // 有新版本推一条给鱼（每个版本只提醒一次、查不到静默）。
    const updateTimer = setTimeout(() => {
      void checkForUpdate(this.opts.dataDir, { timeoutMs: 8000 }).then((text) => {
        if (!text) return;
        void this.host?.pushEvent({
          type: 'bili-video-pro.interaction',
          source: this.id,
          ts: nowIso(this.opts.timezone),
          origin: 'internal',
          text,
          senderKey: 'bili-video-pro:notify',
          meta: { kind: 'update' },
        }, { trigger: 'flush' });
      });
    }, 30_000);
    updateTimer.unref?.();
  }

  /** Opens the browser window on the bilibili home page; `by` names who asked, for the event the other side gets. */
  private async openBrowser(by: 'operator' | 'bot'): Promise<string> {
    if (this.browser.connected && this.mode !== 'idle') return `浏览器已经开着,${this.stateLine()}`;
    this.startError = null;
    const started = Date.now();
    try {
      await this.browser.goto(HOME_URL);
    } catch (err) {
      this.startError = (err as Error).message;
      this.ev({ ev: 'browser.fail', lvl: 'error', ms: Date.now() - started, code: codeOf(err), where: 'goto', note: `打开首页失败（${by}）` });
      this.log?.warn('bili-video-pro browser failed to open', { err: this.startError });
      throw err;
    }
    this.ev({ ev: 'browser.open', ms: Date.now() - started, where: 'goto', note: by });
    this.mode = 'browsing';
    this.lastHarvestAt = 0;
    if (by === 'operator') this.pushState('[视频] 操作员打开了 B 站浏览器窗口,停在首页。');
    return '浏览器窗口已打开,停在 B 站首页';
  }

  private async closeBrowser(by: 'operator' | 'bot'): Promise<string> {
    if (!this.browser.connected && this.mode === 'idle') return '浏览器本来就没开';
    this.stopObserving();
    // 2026-10-30：关窗口之前先把 cookie 收进来 —— 主人在窗口里登录完刚关掉的那一次只有这里收得到
    await this.harvestFromBrowser({ replace: true, quiet: true }).catch(() => {});
    await this.browser.stop();
    this.resetVideo();
    this.currentBvid = null;
    this.lastPlayback = null;
    this.mode = 'idle';
    if (by === 'operator') this.pushState('[视频] 操作员关掉了 B 站浏览器窗口。');
    return '浏览器窗口已关闭';
  }

  /** The window went away without a stop (closed by hand, crashed). */
  private onBrowserLost(): void {
    if (this.mode === 'idle') return;
    // 窗口被关掉、进程没了：这一条比什么都值得记，功能会一直哑火
    this.ev({ ev: 'browser.fail', lvl: 'warn', code: 'ELOST', where: 'disconnected', note: '浏览器窗口没了' });
    this.stopObserving();
    this.resetVideo();
    this.currentBvid = null;
    this.lastPlayback = null;
    this.mode = 'idle';
    this.pushState('[视频] B 站浏览器窗口被关掉了。要用再 bvp_browser 打开。');
  }

  async stop(): Promise<void> {
    this.selfWatch?.stop();
    this.stopObserving();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.notifyTimer) clearInterval(this.notifyTimer);
    this.notifyTimer = null;
    this.notifier = null;
    this.qr.stop();
    await this.browser.stop();
    this.mode = 'idle';
    this.host = null;
  }

  private async refreshIdentity(): Promise<void> {
    this.identity = await this.qr.whoami();
    this.sessdata = this.jar.session();
  }

  /**
   * 从那只浏览器里把 B 站 cookie 收回来（含 httpOnly）。主人在窗口里登录一次，
   * 字幕、热评、回复、分享就都有登录态了；浏览器资料目录里的登录也能跨重启带回来。
   * 浏览器没开、或者一时读不到，就当没发生，不打扰用户。
   */
  private async harvestFromBrowser(opts: { replace?: boolean; quiet?: boolean } = {}): Promise<{ count: number; login: boolean; changed: boolean }> {
    if (!this.browser.connected) return { count: this.jar.load().length, login: this.identity.isLogin, changed: false };
    if (this.harvesting) { await this.harvesting; return { count: this.jar.load().length, login: this.identity.isLogin, changed: false }; }
    const wasLogin = this.identity.isLogin;
    let changed = false;
    this.harvesting = (async () => {
      const got = await this.browser.harvestCookies(String(this.cfg.readPage?.loginDomains ?? '').split(/[,，\s]+/));
      // 「从浏览器回收」才按浏览器的现状删；平时的自动回收只增补
      if (!got.length && !opts.replace) return;
      this.jar.merge(got, { replace: opts.replace === true });
      // 收窄：把以前误收的无关站清掉（bilibili 与白名单保留）
      if (this.cfg.readPage?.harvestCookies !== false) {
        const dropped = this.jar.keepDomains(String(this.cfg.readPage?.loginDomains ?? '').split(/[,，\s]+/));
        if (dropped > 0) this.ev({ ev: 'auth.harvest', where: 'cookies', note: `清掉 ${dropped} 条无关站的 cookie` });
      }
      // 比对的是「身份是按哪个 session 算的」，不是这次合并前后的差：
      // 浏览器打开时（attach）已经悄悄合并过一次资料目录里的登录，这里要能认出来
      changed = this.jar.session() !== this.sessdata;
      if (!changed) return;
      await this.refreshIdentity();
      this.ev({ ev: 'auth.harvest', where: 'cookies', note: `浏览器 ${got.length} 个,${this.identity.isLogin ? '已登录' : '未登录'}` });
      if (this.identity.isLogin && !wasLogin && !opts.quiet) {
        this.pushState(`[视频] 从浏览器里认出登录态了${this.identity.uname ? `(账号「${this.identity.uname}」)` : ''},字幕、热评和回复现在都能用了。`);
      }
    })().catch(() => { /* 浏览器正在关或页面刚换,cookie 下一轮再收 */ }).finally(() => { this.harvesting = null; });
    await this.harvesting;
    return { count: this.jar.load().length, login: this.identity.isLogin, changed };
  }

  /** 在窗口里打开 B 站登录页；登录后自动回收,不用再扫码。 */
  private async openLoginPage(): Promise<string> {
    if (this.mode === 'watching' || this.mode === 'paused') await this.leaveWatching();
    this.startError = null;
    const started = Date.now();
    try {
      await this.browser.goto(LOGIN_URL);
    } catch (err) {
      this.startError = (err as Error).message;
      this.ev({ ev: 'browser.fail', lvl: 'error', ms: Date.now() - started, code: codeOf(err), where: 'goto', note: '打不开登录页' });
      throw err;
    }
    this.ev({ ev: 'browser.open', ms: Date.now() - started, where: 'goto', note: 'login' });
    this.mode = 'browsing';
    this.lastHarvestAt = 0;
    this.pushState('[视频] 操作员打开了 B 站登录页,在窗口里登录后登录态会自动带回来。');
    return '浏览器窗口已打开 B 站登录页:扫码或账号密码都行,登录完自动把 cookie 带回来(也可点「从浏览器回收」马上收)。';
  }

  /* ---------- state changes ---------- */

  private onNavigated(url: string, byWorld: boolean): void {
    // the video page rewrites its own URL (tracking query, part) after load; only another video
    // or a non-video page drops what was loaded for this one
    const bvid = url.match(/\/video\/(BV[0-9A-Za-z]{10})/)?.[1] ?? null;
    const sameVideo = bvid !== null && bvid === this.currentBvid;
    this.currentBvid = bvid;
    if (!sameVideo) this.resetVideo();
    if (byWorld) return;
    if (this.mode === 'watching' || this.mode === 'paused') this.stopObserving();
    this.mode = 'browsing';
    setTimeout(() => { void this.reportOperatorNavigation(url); }, 2500).unref?.();
  }

  private async reportOperatorNavigation(url: string): Promise<void> {
    if (!this.host) return;
    let text: string;
    if (/\/video\/BV/.test(url)) {
      await this.browser.waitForVideo(8000);
      const info = await this.browser.videoInfo().catch(() => null);
      this.video = info;
      text = info
        ? `[视频] 操作员在窗口里换到了《${info.title}》(${info.owner},${fmt(info.duration)}${info.parts.length > 1 ? `,第 ${info.p}/${info.parts.length} P` : ''}),没有播放。想看就 bvp_play。`
        : `[视频] 操作员在窗口里打开了 ${url},没有播放。`;
    } else {
      text = `[视频] 操作员把窗口切到了 ${url}。`;
    }
    void this.host.pushEvent({ type: 'bili-video-pro.state', source: this.id, ts: nowIso(this.opts.timezone), text, senderKey: this.id }, { trigger: 'flush' });
  }

  private resetVideo(): void {
    this.video = null;
    this.danmaku.clear();
    this.subtitleTracks = [];
    this.subtitles = [];
    this.subtitleLabel = '';
    this.samples = [];
    this.prevGray = null;
  }

  private async poll(): Promise<void> {
    if (this.mode === 'idle' || !this.host) return;
    // 视频可能开在新页签里(点推荐、自动连播);不接管的话永远停在首页
    const moved = await this.browser.followVideo().catch(() => null);
    if (moved && moved !== this.currentBvid) {
      this.currentBvid = moved;
      this.resetVideo();
    }
    if (this.currentBvid && !this.video) this.ensureVideoInfo();
    // 窗口开着就顺手把 B 站 cookie 收回来：主人在窗口里登录一次就够，之后一直有效
    const harvestEvery = this.identity.isLogin ? 30_000 : 5_000;
    if (Date.now() - this.lastHarvestAt >= harvestEvery) {
      this.lastHarvestAt = Date.now();
      void this.harvestFromBrowser();
    }
    const pb = await this.browser.playback();
    const prev = this.lastPlayback;
    this.lastPlayback = pb;
    if (!pb) return;
    const own = Date.now() < this.ownChangeUntil;
    if (this.mode === 'watching') {
      // 2026-12-06（主人定）：看完判定统一为**位置制**——本视频播过 98% 就算看完，不管
      // ended 有没有触发、连播有没有抢先跳。
      // 2026-12-06 深夜修（哥哥盯着屏幕抓的两条行为 bug）：
      //   ①刹停窗口 1.2s < 轮询间隔 1s，赶不上——刹停提前到剩 3 秒（3s > 1s 轮询，必中）；
      //   ②位置制对刚切换的视频误判——切走瞬间 pb 是新视频（t=0:01）但 endedSeen 还挂着，
      //     finished 第二个条件命中、this.video 还是旧视频/或已空 → 串条。修：endedSeen 命中时
      //     只有 pb 仍是本视频（duration≈ownDur）才带时长/标题推，否则只报"看完了"不带新数据。
      const ownDur = this.video?.duration ?? 0;
      const sameVideo = ownDur > 0 && pb.duration > 0 && Math.abs(pb.duration - ownDur) < 2;
      const finished = (ownDur > 0 && pb.t / ownDur >= 0.98)
        || pb.ended || pb.endedSeen
        || (pb.duration > 0 && pb.t > 1 && pb.duration - pb.t <= 3);
      if (finished) {
        if (!pb.ended) this.browser.clearEndedSeen();
        // 2026-12-06（小汐抓的 flush 重复）：同一视频 8 秒内不重复走看完流程——
        // 连播 resume 会把 paused 的窗口又推回 watching、看完判定再命中一次。
        const nowMs = Date.now();
        const doneBvid = this.currentBvid ?? 'unknown';
        if (this.justFinishedAt && this.justFinishedBvid === doneBvid && nowMs - this.justFinishedAt < 8000) return;
        this.justFinishedAt = nowMs;
        this.justFinishedBvid = doneBvid;
        this.stopObserving();
        // 陪看看完的也算"看过"——记进自看的已看账本，下次自看不再挑同一条。
        if (this.currentBvid) this.selfWatch?.markTogetherWatched(this.currentBvid, this.video?.title ?? '');
        this.mode = 'browsing';
        const title = this.video?.title ?? '';
        const tail = this.subtitles.length ? this.subtitles.slice(-1)[0]?.content?.trim() ?? '' : '';
        const dur = sameVideo ? (pb.duration || ownDur) : ownDur;
        // 2026-12-06（连播有人需要）：stopAtEnd=false 时不刹停、不拦连播——自然跳下一个，
        // 每个视频看完只推一条轻量状态（不推 flush 大事件，连播链一路看下去也不刷屏）。
        if (this.cfg.playback?.stopAtEnd === false) {
          this.pushState(`[视频] 《${title}》看完了(${fmt(dur)})，连播继续。`);
          return;
        }
        // 看完刹停（默认）：停在本条片尾/新视频开头，主动问要不要换一个。
        void this.browser.pause().catch(() => {});
        // 看完主动开口，但**不写死话术**——固定文案就是话术壳（他会抓）。事件里只给素材，
        // 措辞和感想由桌宠现场自己组织。串条防线：只有确认 pb 还是本视频才带新视频的时长。
        this.pushState(`[视频] 《${title}》看完了(${fmt(dur)})。`);
        void this.host?.pushEvent({
          type: 'bili-video-pro.interaction',
          source: this.id,
          ts: nowIso(this.opts.timezone),
          origin: 'internal',
          text: `《${title}》看完了（全长 ${fmt(dur)}）。${tail ? `最后一句字幕是「${tail.slice(0, 40)}」。` : ''}` +
            `看完的感想和"要不要换一个"怎么说，你自己组织——多样一点，别每回一个腔调。换视频的选项：点名一个（bvp_open 带 bvid 或 keyword）、让我挑（bvp_watch_now）、或者先歇会儿。`,
          senderKey: 'bili-video-pro:notify',
          meta: { kind: 'ended', bvid: this.currentBvid ?? null, duration: dur },
        }, { trigger: 'flush' });
        return;
      }
      // the player pauses itself for a moment when switching quality; only a pause that holds is the operator's
      this.pauseSeen = pb.paused && !own ? this.pauseSeen + 1 : 0;
      if (this.pauseSeen >= 3) {
        this.pauseSeen = 0;
        this.stopObserving();
        this.mode = 'paused';
        this.pushState(`[视频] 操作员在窗口里暂停了,停在 ${fmt(pb.t)}。`);
        return;
      }
      const stalled = !pb.paused && (pb.readyState < 3 || (prev && !prev.paused && pb.t === prev.t));
      if (stalled) {
        this.stalledSince ||= Date.now();
        if (!this.stallReported && Date.now() - this.stalledSince > this.cfg.playback.stallSec * 1000) {
          this.stallReported = true;
          const ahead = pb.bufferedEnd > pb.t ? `缓冲到 ${fmt(pb.bufferedEnd)}` : '没有缓冲';
          this.pushState(`[视频] 播放器在 ${fmt(pb.t)} 卡住加载超过 ${this.cfg.playback.stallSec} 秒,${ahead},当前画质 ${pb.quality || '未知'}。一直卡可以 bvp_quality 降一档。`);
        }
      } else {
        if (this.stallReported) this.pushState(`[视频] 播放器恢复了,现在 ${fmt(pb.t)}。`);
        this.stalledSince = 0;
        this.stallReported = false;
      }
    } else if (this.mode === 'paused') {
      this.resumeSeen = !pb.paused && !own ? this.resumeSeen + 1 : 0;
      if (this.resumeSeen >= 2) {
        this.resumeSeen = 0;
        this.mode = 'watching';
        this.lastObservedT = pb.t;
        this.startObserving();
        this.pushState(`[视频] 操作员在窗口里继续播放了,从 ${fmt(pb.t)} 起。`);
      }
    } else if (this.mode === 'browsing') {
      // 操作员自己点了播放:跟着进入观看,而不是一直显示「只开了页面」
      if (this.currentBvid && !pb.paused && !pb.ended && pb.t > 0.2 && !own && !this.adopting) {
        // 视频信息还在后台读:这轮先不接管,等下一轮 poll 再试
        if (this.loadingVideo > 0) return;
        this.adopting = true;
        try {
          if (!this.video) {
            this.loadingVideo += 1;
            try { await this.loadVideoPage(); } finally { this.loadingVideo -= 1; }
          }
          this.mode = 'watching';
          this.lastObservedT = Math.max(0, pb.t - 0.5);
          this.startObserving();
          this.pushState(`[视频] ${this.video ? `《${this.video.title}》` : ''}开始播放,从 ${fmt(pb.t)} 起,画面开始送来。`);
        } finally {
          this.adopting = false;
        }
      }
    }
  }

  private pushState(text: string): void {
    if (!this.host) return;
    void this.host.pushEvent({ type: 'bili-video-pro.state', source: this.id, ts: nowIso(this.opts.timezone), text, senderKey: this.id }, { trigger: 'flush' });
  }

  /* ---------- observation ---------- */

  private startObserving(): void {
    this.stopObserving();
    this.samples = [];
    this.prevGray = null;
    this.lastObservedAt = Date.now();
    this.stalledSince = 0;
    this.stallReported = false;
    const period = Math.max(100, Math.round(1000 / this.cfg.observe.captureFps));
    this.captureTimer = setInterval(() => { void this.capture(); }, period);
    this.captureTimer.unref?.();
    this.armObservation();
    void this.ensureSubtitles();
  }

  private stopObserving(): void {
    if (this.captureTimer) clearInterval(this.captureTimer);
    this.captureTimer = null;
    if (this.observeTimer) clearTimeout(this.observeTimer);
    this.observeTimer = null;
    this.observeQueued = false;
  }

  private async capture(): Promise<void> {
    if (this.mode !== 'watching') return;
    const o = this.cfg.observe;
    const s = await this.browser.sample(o.cellWidth, o.cellHeight, o.jpegQuality);
    if (!s) {
      // 2026-12-06（小汐实测：自动拼图一条没收到）：sample 返回 null 之前是静默的——
      // 窗口被挡/后台标签节流/video 没就绪都会走到这，日志里什么都看不见。补一条可诊断的。
      this.ev({ ev: 'frame.fail', lvl: 'warn', ms: Date.now() - (this.lastSampleDiag ?? 0), code: 'ENULL', where: 'sample', note: 'sample 返回空（窗口被挡或播放器未就绪）' });
      this.lastSampleDiag = Date.now();
      return;
    }
    const last = this.samples.at(-1);
    if (last && s.t <= last.t) return;
    const luma = s.gray.reduce((a, b) => a + b, 0) / s.gray.length;
    const mafd = this.prevGray ? meanAbsDiff(this.prevGray, s.gray) : 0;
    // a cut is a jump in frame difference, not a large difference: steady motion keeps mafd
    // level, so min(mafd, |mafd − previous mafd|) stays low for it (ffmpeg's scene score)
    const diff = Math.min(mafd, Math.abs(mafd - this.prevMafd));
    this.prevMafd = mafd;
    this.prevGray = s.gray;
    this.samples.push({ t: s.t, jpeg: s.jpeg, w: s.w, h: s.h, hash: dhash(s.gray, 64, 36), luma, diff });
    if (this.samples.length > SAMPLE_CAP) this.samples.splice(0, this.samples.length - SAMPLE_CAP);
  }

  private armObservation(): void {
    if (this.observeTimer || this.observeQueued || this.mode !== 'watching') return;
    const wait = Math.max(0, this.cfg.observe.minIntervalSec * 1000 - (Date.now() - this.lastObservedAt));
    this.observeTimer = setTimeout(() => {
      this.observeTimer = null;
      if (this.mode !== 'watching' || !this.host) return;
      this.observeQueued = true;
      this.host.pushDeferred({ type: 'bili-video-pro.scene', senderKey: this.id, render: () => this.renderScene() }, { trigger: 'debounce' });
    }, wait);
    this.observeTimer.unref?.();
  }

  /** Builds the observation at delivery time, then arms the next one. */
  private async renderScene(): Promise<{ text: string; blobs: Array<{ bytes: Uint8Array; mime: string; name: string; fallbackText: string }> } | null> {
    this.observeQueued = false;
    const started = Date.now();
    try {
      if (this.mode !== 'watching') return null;
      const o = this.cfg.observe;
      const t0 = this.lastObservedT;
      const pool = this.samples.filter((s) => s.t > t0);
      if (!pool.length) return null;
      const t1 = pool[pool.length - 1].t;
      const gap = Math.max(0.5, t1 - t0);
      const idx = selectFrames(pool, gap, o);
      const chosen = idx.map((i) => pool[i]);
      // 2026-12-06 deep-night: locate EEMPTY - log pool/chosen/jpeg length at entry
      this.ev({ ev: 'frame.capture', ms: Date.now() - started, where: 'renderScene', note: `pool=${pool.length} chosen=${chosen.length} jpegLen=${chosen[0]?.jpeg?.length ?? 0}` });
      // 2026-12-06（主人点头）：回放判定要在静帧判定之前——回放段（seek 回旧片段）就算画面
      // 没变也要走省流档拼图+带标记（小汐实测：AI 静图视频回放时被静帧压掉、回放标记永远出不来）。
      const isReplay = t1 <= this.maxObservedVideoT && this.maxObservedVideoT > 0;
      // 2026-12-06（用户反馈「播放中反复推相同拼图浪费 token」）：静帧轮不拼图——
      // 最新画面与上一轮完全相同（dHash 逐字符相等）时只推一行文字，token 从拼图的几百降到一行。
      // 回放轮豁免（上面已判 isReplay）；时间戳照常推进（lastObservedT），下一轮的窗口照常算。
      const newestHash = chosen[chosen.length - 1].hash;
      if (!isReplay && this.lastNewestHash === newestHash) {
        this.lastObservedT = t1;
        this.lastObservedAt = Date.now();
        this.samples = this.samples.filter((s) => s.t > t1 - 1);
        this.ev({ ev: 'frame.capture', ms: Date.now() - started, where: 'montage', note: '静帧跳过' });
        return { text: `[视频]${this.video ? ` 《${this.video.title}》` : ''} ${fmt(t1)}:画面与上次观察相同（静帧），播放仍在继续。`, blobs: [] };
      }
      this.lastNewestHash = newestHash;
      // 拼图砍到 2 格、字幕只给没推过的行（isReplay 已在静帧判定前算好）。新段落照常全量。
      const pick = isReplay ? chosen.slice(-2) : chosen;
      const grid = gridFor(pick.length);
      // cells share the newest frame's orientation; an odd one out is scaled into it
      const newest = pick[pick.length - 1];
      const m = await this.browser.montage(pick.map((c) => c.jpeg), grid.cols, grid.rows, newest.w, newest.h, o.jpegQuality, pick.map((c, i) => `#${i + 1} ${fmt(c.t)}`));
      if (!m) {
        this.ev({ ev: 'frame.fail', lvl: 'warn', ms: Date.now() - started, code: 'EEMPTY', where: 'montage', note: '拼图没出来' });
        return null;
      }
      // 2026-12-06（用户反馈「拼图拼不起来」）：全格 decode 失败的废图不推事件；部分失败注明哪几格缺失，
      // 让模型知道画面不完整，而不是对着黑格瞎描述。
      if (m.failedCells >= pick.length) {
        this.ev({ ev: 'frame.fail', lvl: 'warn', ms: Date.now() - started, code: 'EALLFAIL', where: 'montage', note: `拼图 ${chosen.length} 格全部解码失败` });
        return null;
      }
      const jpeg = m.jpeg;
      const cellNote = m.failedCells > 0 ? `\n（画面 ${m.failedCells} 格解码失败未画出，这一轮的画面信息不完整）` : '';
      const bytes = Buffer.from(jpeg, 'base64');
      this.lastObservedT = t1;
      this.lastObservedAt = Date.now();
      this.samples = this.samples.filter((s) => s.t > t1 - 1);
      this.sceneCount++;
      if (t1 > this.maxObservedVideoT) this.maxObservedVideoT = t1;
      this.lastMontage = { jpeg: bytes, at: new Date().toISOString(), cells: pick.length };

      const v = this.video;
      const lines: string[] = [];
      lines.push(`[视频]${v ? ` 《${v.title}》` : ''} 现在 ${fmt(t1)}${v ? ` / ${fmt(v.duration)}` : ''}${isReplay ? '（回放段，省流）' : ',播放中。'}`);
      const times = pick.map((c, i) => `${fmt(c.t)}${i === pick.length - 1 ? '(最新)' : ''}`).join('、');
      lines.push(pick.length === 1 ? `画面 1 格:${times}` : `画面 ${pick.length} 格(${grid.cols}×${grid.rows},左→右、上→下):${times}`);
      const events = describeEvents(pool, o, fmt);
      if (events.length) lines.push(`检测:${events.join(';')}`);
      if (v) {
        const entered = v.chapters.filter((c) => c.from > t0 && c.from <= t1);
        if (entered.length) lines.push(`进入章节:${entered.map((c) => `${fmt(c.from)}「${c.title}」`).join('、')}`);
      }
      if (!this.subtitles.length) await this.ensureSubtitles();
      const subData = this.cfg.subtitle.enabled && this.subtitles.length > 0;
      const dmData = this.cfg.danmaku.enabled && this.danmaku.size > 0;
      const cells = cellSpans(pick.map((c) => c.t), t0).map((span) => ({
        ...span,
        subtitles: subData
          ? subtitlesBetween(this.subtitles, span.from, span.to).slice(0, 2).map((l) => l.content.trim()).filter(Boolean)
          : [],
        danmaku: dmData ? this.danmaku.between(span.from, span.to).length : null,
      }));
      if (cells.length) lines.push(renderStoryboard(cells, { fmt, subtitleData: subData }));
      if (this.cfg.subtitle.enabled && this.subtitles.length) {
        const subAll = subtitlesBetween(this.subtitles, t0, t1);
        const sub = subAll.filter((l) => !this.seenSubtitleFrom.has(l.from));
        for (const l of sub) this.seenSubtitleFrom.add(l.from);
        if (sub.length) lines.push(`字幕(${this.subtitleLabel}):${sub.map((l) => `${fmt(l.from)} ${l.content}`).join(' | ')}`);
      }
      if (this.cfg.danmaku.enabled && this.danmaku.size) {
        const dm = this.danmaku.between(t0, t1);
        if (dm.length) {
          const quoted = spread(dm, this.cfg.danmaku.maxPerScene);
          lines.push(`视频弹幕 ${fmt(t0)}–${fmt(t1)} 共 ${dm.length} 条${quoted.length < dm.length ? `,引 ${quoted.length} 条` : ''}:${quoted.map((d) => `${fmt(d.t)} ${d.content}`).join(';')}`);
        }
      }
      this.ev({ ev: 'frame.capture', ms: Date.now() - started, where: 'montage', note: `${pick.length} 格` });
      return { text: lines.join('\n') + cellNote, blobs: [{ bytes, mime: 'image/jpeg', name: `scene-${this.sceneCount}.jpg`, fallbackText: `画面拼图 ${chosen.length} 格` }] };
    } catch (err) {
      this.ev({ ev: 'frame.fail', lvl: 'error', ms: Date.now() - started, code: codeOf(err), where: 'montage', note: '观察帧渲染出错' });
      this.log?.warn('bili-video-pro scene render failed', { err: (err as Error).message });
      return null;
    } finally {
      this.armObservation();
    }
  }

  private async ensureSubtitles(): Promise<void> {
    if (!this.cfg.subtitle.enabled || this.subtitles.length || !this.subtitleTracks.length) return;
    const track = this.subtitleTracks.find((t) => /^ai-zh/.test(t.lan)) ?? this.subtitleTracks.find((t) => /^zh/.test(t.lan)) ?? this.subtitleTracks[0];
    const lines = await this.browser.fetchSubtitle(track.url);
    if (lines.length) {
      this.subtitles = lines;
      this.subtitleLabel = track.label;
    }
  }

  /* ---------- tools ---------- */

  tools(): ToolDef[] {
    // 关掉的工具直接不注册：模型那边根本看不到它，不占前缀，比「调了再拒绝」干净
    // （2026-10-30 他要求：网页总开关关闭后不调用工具、不占前缀）
    const off = new Set<string>();
    if (this.cfg.inbox?.enabled === false) off.add('bvp_inbox');
    if (this.cfg.readPage?.enabled === false) off.add('bvp_read_page');
    if (this.cfg.agent?.enabled !== true) off.add('bvp_agent');
    const decls = off.size ? BILI_VIDEO_PRO_TOOL_DECLS.filter((d) => !off.has(d.name)) : BILI_VIDEO_PRO_TOOL_DECLS;
    const handlers: Record<string, (args: Args) => Promise<ToolOutcome>> = {
      bvp_browser: async (a) => ({ text: a.action === 'close' ? await this.closeBrowser('bot') : await this.openBrowser('bot') }),
      bvp_open: (a) => this.open(a),
      bvp_play: (a) => this.play(a),
      bvp_pause: () => this.pauseTool(),
      bvp_seek: (a) => this.seek(a),
      bvp_look: (a) => this.look(a),
      bvp_quality: (a) => this.quality(a),
      bvp_exit: () => this.exit(),
      bvp_autonext: async (a) => {
        const on = a.on === true;
        const r = await this.browser.setAutoNext(!on).catch((err: Error) => ({ ok: false, message: `设置没成上：${err.message}` }));
        return { text: r.ok ? `自动连播已${on ? '开启' : '关掉'}。${r.message}` : `没改成：${r.message}` };
      },
      bvp_search: (a) => this.search(a),
      bvp_related: (a: Args) => this.related(a ?? {}),
      bvp_comments: (a) => this.comments(a),
      bvp_scroll: (a) => this.scroll(a),
      bvp_snapshot: () => this.snapshot(),
      bvp_read_page: (a) => this.readPageTool(a),
      bvp_inbox: (a) => this.inboxTool(a),
    bvp_dm: (a) => this.dmTool(a),
      bvp_approve: (a) => this.approveTool(a),
      bvp_agent: (a) => this.runAgent(a),
      bvp_share: async (a) => this.shareVideo(a),
      bvp_watch_now: async (a) => {
        const mode = a.mode === 'frames' ? 'frames' : a.mode === 'text' ? 'text' : undefined
        const wantFrames = Number.isFinite(Number(a.frames)) && Number(a.frames) > 0 ? Number(a.frames) : undefined
        const bvid = typeof a.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(a.bvid.trim()) ? a.bvid.trim() : undefined
        const keyword = typeof a.keyword === 'string' && a.keyword.trim() ? a.keyword.trim() : undefined
        // 2026-12-02（issue#1）：手动指定 BV 也查已看清单——force 只在调用方明说时绕过去重。
        const force = a.force === true
        const r = await (this.selfWatch?.watchNow(force, mode, wantFrames, '手动', { bvid, keyword, force, question: String(a.question ?? '').trim() || undefined, ...zoomOf(a) }) ?? Promise.resolve('自看未初始化'))
        return { text: r }
      },
    };
    return decls.map((decl) => ({
      ...decl,
      handler: async (args: Args) => {
        try {
          // open and search bring the window up themselves; the rest work on a page that is already there
          // 2026-10-31：bvp_related 现在没窗口也能用（走接口），别再拦它。
          if (this.mode === 'idle' && !['bvp_browser', 'bvp_open', 'bvp_search', 'bvp_related', 'bvp_share', 'bvp_watch_now', 'bvp_read_page', 'bvp_inbox', 'bvp_dm', 'bvp_agent'].includes(decl.name)) {
            return { text: `[${decl.name} 没执行] 这个工具需要已经打开的页面：先用 bvp_open 打开一条，或者 bvp_browser open。`, failed: true };
          }
          const out = await handlers[decl.name](args);
          if (this.mode === 'idle' && this.browser.connected) this.mode = 'browsing';
          return out;
        } catch (err) {
          if (err instanceof BrowserRefusal) return { text: `[${decl.name} 没执行] ${err.message}。`, failed: true };
          return { text: `[${decl.name} 失败] ${(err as Error).message}`, failed: true };
        }
      },
    }));
  }

  /** 后台补一次视频信息（标题、时长、分 P），失败不吵。 */
  private ensureVideoInfo(): void {
    if (!this.currentBvid || this.video || this.loadingVideo > 0) return;
    this.loadingVideo += 1;
    void this.loadVideoPage()
      .catch(() => null)
      .finally(() => { this.loadingVideo -= 1; });
  }

  private async loadVideoPage(): Promise<VideoInfo | null> {
    await this.browser.waitForVideo();
    for (let i = 0; i < 5; i++) {
      const info = await this.browser.videoInfo();
      if (info) { this.video = info; break; }
      await sleep(400);
    }
    // the subtitle list rides on the player-info response; give it a moment to arrive
    for (let i = 0; i < 10 && !(this.video && this.browser.playerInfoCid === this.video.cid); i++) await sleep(400);
    return this.video;
  }

  private describeVideo(v: VideoInfo): string {
    const parts = v.parts.length > 1 ? `,共 ${v.parts.length} P,现在第 ${v.p} P「${v.parts.find((x) => x.p === v.p)?.title ?? ''}」` : '';
    const subs = this.subtitleTracks.length ? `字幕:${this.subtitleTracks.map((t) => t.label).join('、')}` : '没有字幕';
    const desc = v.desc.replace(/\s+/g, ' ').trim();
    const chapters = v.chapters.length ? `\n章节:${v.chapters.map((c) => `${fmt(c.from)}「${c.title}」`).join('、')}` : '';
    return `《${v.title}》 UP 主 ${v.owner},${fmt(v.duration)},${v.views} 次播放${parts}。${subs};视频弹幕已载入 ${this.danmaku.size} 条(播放中会继续载入)。${desc ? `\n简介:${desc.slice(0, 200)}${desc.length > 200 ? '…' : ''}` : ''}${chapters}`;
  }

  private async open(args: Args): Promise<ToolOutcome> {
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    const p = typeof args.p === 'number' && args.p >= 1 ? Math.round(args.p) : 0;
    if (this.mode === 'watching' || this.mode === 'paused') await this.leaveWatching();
    if (!target) {
      await this.browser.goto(HOME_URL);
      this.mode = 'browsing';
      await sleep(1500);
      this.lastList = await this.browser.listVideos({ max: LIST_MAX });
      return { text: `已回到 B 站首页。首页上的视频:\n${listText(this.lastList)}` };
    }
    let url: string;
    let revealed = '';
    if (/^\d{1,2}$/.test(target)) {
      const entry = this.lastList.find((e) => e.n === Number(target));
      if (!entry) throw new BrowserRefusal(`上一次列表里没有第 ${target} 条${this.lastList.length ? `(有 1–${this.lastList.length})` : '(还没有列表,先搜索或看推荐)'}`);
      if (await this.browser.revealVideo(entry.bvid)) revealed = '(先把那张卡片滚到了画面里)';
      url = entry.url;
    } else if (/^BV[0-9A-Za-z]{10}$/.test(target)) {
      url = `https://www.bilibili.com/video/${target}`;
    } else {
      let u: URL;
      try { u = new URL(target.startsWith('http') ? target : `https://${target}`); } catch { throw new BrowserRefusal(`「${target}」不是 BV 号、网址或列表序号`); }
      const host = u.hostname.toLowerCase();
      const isBili = /(^|\.)bilibili\.com$/.test(host) || /(^|\.)b23\.tv$/.test(host);
      // 2026-10-30：为了「主人登录一次、之后后台读」，允许在这里打开 readPage.loginDomains 里的站
      const loginDomains = String(this.cfg.readPage?.loginDomains ?? '').split(/[,，\s]+/).map((d) => d.trim().toLowerCase()).filter(Boolean);
      const isLoginSite = loginDomains.some((d) => host === d || host.endsWith('.' + d));
      if (!isBili && !isLoginSite) throw new BrowserRefusal('这个窗口只开 bilibili，和设置里「允许在这个窗口里打开的站」；' + host + ' 不在名单里。');
      url = u.toString();
    }
    if (p > 1 && /\/video\//.test(url)) url += (url.includes('?') ? '&' : '?') + `p=${p}`;
    await this.browser.goto(url);
    this.mode = 'browsing';
    if (!/\/video\//.test(this.browser.url())) {
      await sleep(1500);
      this.lastList = await this.browser.listVideos({ max: LIST_MAX });
      return { text: `已打开 ${this.browser.url()}${revealed}。${this.lastList.length ? `页面上的视频:\n${listText(this.lastList)}` : ''}` };
    }
    const info = await this.loadVideoPage();
    if (!info) return { text: `已打开 ${this.browser.url()}${revealed},但页面上读不到视频信息(可能不是视频页,或还在加载)。`, failed: true };
    return { text: `已打开视频页${revealed},没有播放。${this.describeVideo(info)}\n要看就 bvp_play。` };
  }

  private async play(args: Args): Promise<ToolOutcome> {
    if (!/\/video\//.test(this.browser.url())) throw new BrowserRefusal('当前窗口不是视频页;先 bvp_open 打开一个视频');
    if (!this.video) await this.loadVideoPage();
    const from = typeof args.fromSec === 'number' && args.fromSec >= 0 ? args.fromSec : undefined;
    this.ownChangeUntil = Date.now() + 3000;
    await this.browser.setWebFullscreen(true);
    await this.browser.play(from);
    await sleep(600);
    const pb = await this.browser.playback();
    this.mode = 'watching';
    this.lastObservedT = pb?.t ?? from ?? 0;
    this.lastPlayback = pb;
    this.startObserving();
    const o = this.cfg.observe;
    return { text: `开始看${this.video ? `《${this.video.title}》` : ''},从 ${fmt(pb?.t ?? from ?? 0)} 起,画面 ${pb?.width ?? '?'}×${pb?.height ?? '?'}。之后每隔约 ${o.minIntervalSec} 秒自动收到一条观察帧。` };
  }

  private async pauseTool(): Promise<ToolOutcome> {
    if (this.mode !== 'watching') return { text: this.mode === 'paused' ? '已经是暂停状态。' : '现在没有在看视频。' };
    this.ownChangeUntil = Date.now() + 3000;
    await this.browser.pause();
    this.stopObserving();
    this.mode = 'paused';
    const pb = await this.browser.playback();
    return { text: `已暂停,停在 ${fmt(pb?.t ?? 0)}。bvp_play 继续。` };
  }

  private async seek(args: Args): Promise<ToolOutcome> {
    if (this.mode !== 'watching' && this.mode !== 'paused') throw new BrowserRefusal('现在没有在看视频;先 bvp_play');
    const pb = await this.browser.playback();
    if (!pb) throw new BrowserRefusal('页面上没有播放器');
    let to: number;
    if (typeof args.toSec === 'number') to = args.toSec;
    else if (typeof args.bySec === 'number') to = pb.t + args.bySec;
    else throw new BrowserRefusal('给 toSec 或 bySec');
    to = Math.max(0, Math.min(pb.duration || to, to));
    this.ownChangeUntil = Date.now() + 3000;
    await this.browser.seek(to);
    if (this.mode === 'paused') { await this.browser.play(); this.mode = 'watching'; }
    this.lastObservedT = to;
    this.samples = [];
    this.prevGray = null;
    this.startObserving();
    return { text: `已跳到 ${fmt(to)}${pb.duration ? ` / ${fmt(pb.duration)}` : ''},继续播放。` };
  }

  private async look(args: Args): Promise<ToolOutcome> {
    const zoom = zoomOf(args);
    if (zoom.fromSec !== undefined || zoom.toSec !== undefined) return this.lookRange(zoom);
    const o = this.cfg.observe;
    const nums = [args.x, args.y, args.width, args.height];
    const region = nums.every((n) => typeof n === 'number') ? { x: clamp01(args.x as number), y: clamp01(args.y as number), width: clamp01(args.width as number), height: clamp01(args.height as number) } : undefined;
    const f = await this.browser.frame(o.cellWidth * 2, o.cellHeight * 2, Math.max(o.jpegQuality, 0.85), region);
    if (!f) throw new BrowserRefusal('页面上没有正在播放或已加载的视频画面');
    const where = region ? `区域 (${region.x.toFixed(2)}, ${region.y.toFixed(2)}) ${region.width.toFixed(2)}×${region.height.toFixed(2)}` : '整帧';
    return { text: `${fmt(f.t)} 的画面,${where},${f.width}×${f.height}。`, blobs: [{ bytes: Buffer.from(f.jpeg, 'base64'), mime: 'image/jpeg', name: 'look.jpg', fallbackText: `视频画面 ${f.width}×${f.height}` }] };
  }

  /** 只看某一段：单独抽那几格，不跳播放位置，观众看到的画面不动。 */
  private async lookRange(zoom: { fromSec?: number; toSec?: number; cells?: number }): Promise<ToolOutcome> {
    if (!this.selfWatch) throw new BrowserRefusal('自看模块还没初始化，先等它起来');
    let v = this.video;
    if (!v) {
      if (!/\/video\//.test(this.browser.url())) throw new BrowserRefusal('当前窗口不是视频页,给不了区间');
      v = await this.loadVideoPage();
    }
    if (!v) throw new BrowserRefusal('读不到这个视频的信息,给不了区间');
    const pb = await this.browser.playback();
    const shot = await this.selfWatch.segmentFrames(v.bvid, v.duration || pb?.duration || 0, zoom);
    if (!shot.blobs.length) return { text: `只看 ${fmt(shot.from)}–${fmt(shot.to)}:一张也没抽到。`, failed: true };
    const clipped = shot.clamped ? `(要的区间超出片长,截到 ${fmt(shot.to)})` : '';
    const times = shot.points.map((t) => fmt(t)).join('、');
    return {
      text: `只看 ${fmt(shot.from)}–${fmt(shot.to)} 的 ${shot.blobs.length} 格:${times}${clipped}。播放位置没动。`,
      blobs: shot.blobs,
    };
  }

  private async quality(args: Args): Promise<ToolOutcome> {
    if (!/\/video\//.test(this.browser.url())) throw new BrowserRefusal('当前窗口不是视频页');
    const want = typeof args.level === 'string' ? args.level.trim() : '';
    const describe = (list: Array<{ label: string; active: boolean }>) => list.map((q) => `${q.label}${q.active ? '(当前)' : ''}`).join(' | ');
    let list = await this.browser.qualityOptions();
    if (!list.length) throw new BrowserRefusal('播放器的画质菜单还没出现(视频还没开始加载)');
    if (!want) return { text: `画质档位:${describe(list)}。` };
    this.ownChangeUntil = Date.now() + 5000;
    if (!(await this.browser.setQuality(want))) return { text: `菜单里没有包含「${want}」的档位。现有:${describe(list)}。`, failed: true };
    await sleep(1500);
    list = await this.browser.qualityOptions();
    const pb = await this.browser.playback();
    return { text: `已点「${want}」。现在:${describe(list)};播放器显示 ${pb?.quality || '未知'},画面 ${pb?.width ?? '?'}×${pb?.height ?? '?'}(切换要几秒生效,标「大会员」「登录即享」的档位点了也不会生效)。` };
  }

  private async leaveWatching(): Promise<void> {
    this.ownChangeUntil = Date.now() + 3000;
    this.stopObserving();
    await this.browser.pause().catch(() => {});
    await this.browser.setWebFullscreen(false).catch(() => {});
    this.mode = 'browsing';
  }

  private async exit(): Promise<ToolOutcome> {
    if (this.mode !== 'watching' && this.mode !== 'paused') return { text: '现在就在逛页面的状态。' };
    const pb = await this.browser.playback();
    await this.leaveWatching();
    return { text: `已退出观看,停在 ${fmt(pb?.t ?? 0)},页面留在这个视频。` };
  }

  private async search(args: Args): Promise<ToolOutcome> {
    const keyword = typeof args.keyword === 'string' ? args.keyword.trim() : '';
    if (!keyword) throw new BrowserRefusal('keyword 是空的');
    const page = typeof args.page === 'number' && args.page >= 1 ? Math.round(args.page) : 1;
    // 2026-10-31 小汐报的：只是查 BV 号，不该在桌面上弹出浏览器窗口。
    // 窗口没开、又没显式要页面（open:true）时，走 HTTP 搜索，不开窗。
    const wantPage = args.open === true || this.browser.connected;
    if (!wantPage && this.selfWatch) {
      try {
        const list = await this.selfWatch.searchVideos(keyword, page);
        if (list.length) {
          const lines = list
            .slice(0, LIST_MAX)
            .map((v, i) => `${i + 1}. ${v.bvid}  ${v.title.slice(0, 40)}  · ${v.owner}  · ${fmt(v.duration)}`);
          return {
            text:
              `搜「${keyword}」第 ${page} 页，${list.length} 条（没开窗口，只用接口）：\n` +
              `${lines.join('\n')}\n要打开某条用 bvp_open；想真打开搜索页再搜一次传 open:true。`,
          };
        }
        // 接口没结果就落到页面路径（下面照旧会开窗）
      } catch {
        /* 接口失败也回落到页面路径 */
      }
    }
    if (this.mode === 'watching' || this.mode === 'paused') await this.leaveWatching();
    await this.browser.goto(`https://search.bilibili.com/all?keyword=${encodeURIComponent(keyword)}${page > 1 ? `&page=${page}` : ''}`);
    this.mode = 'browsing';
    await sleep(2000);
    this.lastList = await this.browser.listVideos({ max: LIST_MAX });
    if (!this.lastList.length) return { text: `搜索「${keyword}」的结果页打开了,但页面上没读到视频卡片;用 bvp_snapshot 看一眼。`, failed: true };
    return { text: `搜索「${keyword}」第 ${page} 页,${this.lastList.length} 条:\n${listText(this.lastList)}\nbvp_open 给序号打开。` };
  }

  private async related(args: Args = {}): Promise<ToolOutcome> {
    // 2026-10-31：窗口没开时不该为了"看相关推荐"弹一个窗口出来。
    // 有 BV 号（参数或当前视频）就走接口；否则才要求页面。
    const wantPage = args.open === true || this.browser.connected;
    if (!wantPage) {
      const bvid = typeof args.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(args.bvid)
        ? args.bvid
        : this.video?.bvid;
      if (!bvid) throw new BrowserRefusal('没开窗口，也不知道是哪个视频：给 bvid，或者用 bvp_open 打开一条再问相关推荐');
      try {
        const res = await fetch(`https://api.bilibili.com/x/web-interface/archive/related?bvid=${bvid}`, {
          headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', referer: 'https://www.bilibili.com/' },
        });
        const j: any = await res.json();
        const list: any[] = Array.isArray(j?.data) ? j.data : [];
        const rows = list
          .filter((v) => /^BV[0-9A-Za-z]{10}$/.test(String(v?.bvid ?? '')))
          .slice(0, 15)
          .map((v, i) => `${i + 1}. ${v.bvid}  ${String(v.title ?? '').slice(0, 40)}  · ${String(v.owner?.name ?? '')}`);
        if (rows.length) {
          return { text: `相关推荐 ${rows.length} 条（没开窗口，只用接口）：\n${rows.join('\n')}\n要打开用 bvp_open。` };
        }
      } catch {
        /* 接口失败就要求页面 */
      }
      throw new BrowserRefusal('没读到相关推荐；用 bvp_open 打开一条视频再试');
    }
    if (!/\/video\//.test(this.browser.url())) throw new BrowserRefusal('当前窗口不是视频页');
    const exclude = this.video?.bvid;
    let list = await this.browser.listVideos({ within: '#reco_list, .recommend-list-v1, .rec-list, .video-page-card-small', exclude, max: 15 });
    if (!list.length) list = await this.browser.listVideos({ exclude, max: 15 });
    this.lastList = list;
    if (!list.length) return { text: '页面上没读到相关推荐。', failed: true };
    return { text: `相关推荐 ${list.length} 条:\n${listText(list)}\nbvp_open 给序号打开。` };
  }

  private async comments(args: Args): Promise<ToolOutcome> {
    if (!/\/video\//.test(this.browser.url())) throw new BrowserRefusal('当前窗口不是视频页');
    if (this.mode === 'watching' || this.mode === 'paused') await this.leaveWatching();
    const count = typeof args.count === 'number' ? Math.max(1, Math.min(50, Math.round(args.count))) : 15;
    const list = await this.browser.readComments(count);
    if (!list.length) return { text: '已滚到评论区,但还没读到评论(可能还在加载,或这个视频关了评论);用 bvp_snapshot 看一眼。', failed: true };
    return { text: `评论区前 ${list.length} 条:\n${list.map((c, i) => `${i + 1}. ${c.user}${c.likes ? `(赞 ${c.likes})` : ''}:${c.text}`).join('\n')}` };
  }

  private async scroll(args: Args): Promise<ToolOutcome> {
    const n = typeof args.screens === 'number' && Number.isFinite(args.screens) ? Math.max(-10, Math.min(10, args.screens)) : 1;
    const r = await this.browser.scrollScreens(n);
    return { text: `滚了 ${n} 屏,页面位置 ${r.y}/${r.height}。` };
  }

  private async snapshot(): Promise<ToolOutcome> {
    const s = await this.browser.screenshot(0.8);
    return { text: `窗口截图:「${s.title}」 ${s.url}`, blobs: [{ bytes: s.jpeg, mime: 'image/jpeg', name: 'window.jpg', fallbackText: '窗口截图' }] };
  }

  /**
   * 读任意网页。顺序是：
   *   1. 先用后台 fetch 读（不开窗口，普通文章够用）；
   *   2. 被 403/要求登录时，带上这只浏览器里该站的 cookie 再读一次；
   *   3. 还不行，而且窗口本来就开着（或这次明确要登录态），才退回浏览器临时页签；
   *   4. 仍然读不到，就推一条事件让桌宠去请主人登录/过验证，绝不假装读过。
   */
  private async readPageTool(args: Args): Promise<ToolOutcome> {
    const conf = this.cfg.readPage;
    if (conf?.enabled === false) return { text: '[bvp_read_page 没执行] 读网页在配置里关掉了。', failed: true };
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!url) return { text: '[bvp_read_page 没执行] 要读哪个网址？给 url。', failed: true };
    const ceiling = clampInt(conf?.maxChars, 8000, 500, 30000);
    const askedChars = Number(args.maxChars);
    const maxChars = Number.isFinite(askedChars) && askedChars > 0 ? Math.min(ceiling, Math.max(200, Math.round(askedChars))) : ceiling;
    const timeoutMs = clampInt(conf?.timeoutMs, 20000, 5000, 60000);
    const wantLogin = resolveUseLogin(conf?.useLogin, args.asLogin);
      // 2026-10-30 他定：**图/视频她说了才给**，不主动塞。
      // media: none（默认）| images | video | all；单次参数优先于配置。
      const MEDIA_CHOICES = ['none', 'images', 'video', 'all'] as const;
      type MediaChoice = (typeof MEDIA_CHOICES)[number];
      const askedMedia = typeof args.media === 'string' ? args.media.trim().toLowerCase() : '';
      const media: MediaChoice = (MEDIA_CHOICES as readonly string[]).includes(askedMedia)
        ? (askedMedia as MediaChoice)
        : (MEDIA_CHOICES as readonly string[]).includes(String(conf?.media ?? 'none'))
          ? (String(conf?.media ?? 'none') as MediaChoice)
          : 'none';
      const wantsImages = media === 'images' || media === 'all';
      const wantsVideo = media === 'video' || media === 'all';
      const imageOpts: PageImageOpts | null = wantsImages
        ? {
            maxImages: clampInt(conf?.maxImages, 3, 1, 5),
            maxImageBytes: clampInt(conf?.maxImageBytes, 2 * 1024 * 1024, 64 * 1024, MAX_TOTAL_IMAGE_BYTES),
          }
        : null;
    const started = Date.now();

    let target: URL;
    try {
      target = validatePublicUrl(url);
    } catch (err) {
      return { text: `[bvp_read_page 没执行] ${(err as Error).message}`, failed: true };
    }

    // 1. 后台 HTTP：默认匿名；明确要登录态时才一开始就带 cookie
    let cookies = wantLogin ? await this.cookieHeaderForRead(target) : '';
    let http = await httpRead(url, { maxChars, timeoutMs, cookies });
    if (http.ok) {
      this.ev({ ev: 'page.read', ms: Date.now() - started, where: 'httpRead', note: `HTTP ${http.status} ${http.bytes}B${this.pageTruncated(http.text, maxChars) ? ' 截断' : ''}` });
      return this.httpPageOutcome(http, target, maxChars, ceiling, timeoutMs, imageOpts);
    }

    // 2. 匿名被拦：拿浏览器里这个站的 cookie 再试一次（贴吧这类通常就过了）
    let usedCookies = cookies !== ''
    let harvestedNow = false
    if (!usedCookies && (http.needLogin || http.status === 401 || http.status === 403)) {
      cookies = await this.cookieHeaderForRead(target);
      // 2026-10-31 小汐发现的洞：cookie 被「清理无关站」清空之后这里会直接跳过重试，
      // 于是她看到 403，而浏览器里其实有登录。空的时候先主动捞一次。
      if (!cookies && this.browser.connected) {
        try {
          await this.harvestFromBrowser({ quiet: true })
          harvestedNow = true
          cookies = await this.cookieHeaderForRead(target)
        } catch {
          /* 捞不到就算了，下面还有浏览器兜底 */
        }
      }
      if (cookies) {
        usedCookies = true;
        http = await httpRead(url, { maxChars, timeoutMs, cookies });
        if (http.ok) {
          this.ev({ ev: 'page.read', ms: Date.now() - started, where: 'httpRead+cookie', note: `HTTP ${http.status} ${http.bytes}B${this.pageTruncated(http.text, maxChars) ? ' 截断' : ''}` });
          return this.httpPageOutcome(http, target, maxChars, ceiling, timeoutMs, imageOpts);
        }
      }
    }

    let reason = http.reason ?? `HTTP ${http.status || '?'} 没读到正文。`
    // 2026-10-31：403/401 且始终拿不到 cookie 时，把话说死——是"浏览器里没这个站登录"，
    // 不是"这站读不了"。顺手提示她让主人登录一次。
    if (
      !usedCookies &&
      (http.status === 401 || http.status === 403 || http.needLogin === true) &&
      !this.browser.connected
    ) {
      reason +=
        '\n（浏览器里没有这个站的登录，所以没有可带的 cookie：让主人在那只浏览器里登录一次，再读就能过。）'
    } else if (!usedCookies && (http.status === 401 || http.status === 403)) {
      reason +=
        (harvestedNow
          ? '\n（刚去浏览器捞过一次登录，这个站没有；'
          : '\n（浏览器里这个站没有登录；') +
        '让主人在窗口里登录一次，再读就能过。）'
    };
    const mayFallback = wantLogin || http.needLogin === true || http.needsJs === true || http.status === 401 || http.status === 403;
    const browserAlreadyOpen = this.browser.connected;

    // 3. 只有窗口已经开着（或这次明确指定登录态）才退回浏览器；普通读页不再为它弹窗
    if (mayFallback && (browserAlreadyOpen || wantLogin)) {
      const useLogin = wantLogin || http.needLogin === true;
      this.ev({ ev: 'page.fallback', ms: Date.now() - started, where: 'readPage', note: `${useLogin ? '带登录态' : '隐身'}：${reason}` });
      try {
        if (!browserAlreadyOpen) await this.openBrowser('bot');
        const digest = await readPage(this.browser, url, {
          maxChars,
          timeoutMs,
          useLogin,
          wantImages: imageOpts !== null,
          maxImageBytes: imageOpts?.maxImageBytes,
        });
        this.ev({ ev: 'page.read', ms: Date.now() - started, where: 'readPage', note: `${useLogin ? '带登录态' : '隐身'} ${digest.bytes}B${digest.truncated ? ' 截断' : ''}` });
        return this.browserPageOutcome(digest, maxChars, ceiling, wantsImages || wantsVideo);
      } catch (err) {
        reason = (err as Error).message;
        this.ev({ ev: 'page.fail', lvl: 'error', ms: Date.now() - started, code: codeOf(err), where: 'readPage', note: `${useLogin ? '带登录态' : '隐身'} ${reason}` });
      }
    } else {
      this.ev({ ev: 'page.fail', lvl: 'warn', ms: Date.now() - started, code: 'EHTTP', where: 'httpRead', note: `${http.status} ${reason}` });
    }

    // 4. 需要人帮忙的失败：请她跟主人说清楚，别猜正文
    const askable = http.needLogin === true || http.needsJs === true || http.status === 401 || http.status === 403 || wantLogin;
    const asked = askable ? await this.askOwnerToRead(target.href, reason, http.needLogin === true, http.needsJs === true) : false;
    // 2026-10-30：贴吧这类站只把正文交给 JS 渲染，后台永远只有空壳；
    // 这种失败别让她以为「再等等就有了」，直接说「要在窗口里打开才读得到」。
    const jsOnly = http.needsJs === true && !this.browser.connected;
    const hint = jsOnly
      ? '\n这个站要开窗口才能读（后台只能拿到空壳页）。要我打开窗口读吗？说一声就开，读完关掉。'
      : asked
        ? '\n已经推了一条提醒给你：去跟主人说一句，请他在这只浏览器里登录/过验证；弄好了再让你读一次。'
        : askable
          ? '\n这件事刚刚已经跟主人说过了，先别反复试同一个地址；等主人说好了再读。'
          : '\n这个失败不像是登录或验证的问题，别反复重试同一个地址。';
    return { text: `[bvp_read_page 没读到] ${reason}${hint}`, failed: true };
  }

  /** 后台读成功：正文 + 顺手取回来的图。取图失败只少一张，不把这次读页判成失败。 */
  private async httpPageOutcome(
    http: HttpDigest,
    target: URL,
    maxChars: number,
    ceiling: number,
    timeoutMs: number,
    images: PageImageOpts | null,
  ): Promise<ToolOutcome> {
    const text = this.renderPage(http.title, http.url ?? target.href, http.text, maxChars, ceiling);
    if (!images) {
      // 她没要图：只报个数，附一句怎么要，不下载（2026-10-30 他要求）
      const n = http.images?.length ?? 0;
      return { text: n ? `${text}\n\n（这页有 ${n} 张图，要不要看？bvp_read_page { url, media: "images" }）` : text };
    }
    if (!http.images?.length) return { text };
    const harvest = await downloadImages(http.images, {
      maxImages: images.maxImages,
      maxImageBytes: images.maxImageBytes,
      timeoutMs: Math.min(15000, timeoutMs),
    });
    const lines: string[] = [];
    if (harvest.picked.length) {
      lines.push(`（附 ${harvest.picked.length} 张图）`);
      harvest.picked.forEach((img, i) => {
        lines.push(`${i + 1}. ${img.alt || '（没有 alt）'} —— ${img.url}`);
      });
    } else {
      lines.push('（网页里有图，但一张也没取到）');
    }
    for (const miss of harvest.misses) lines.push(`第 ${miss.index} 张取不到（${miss.reason}）`);
    const blobs: BlobInput[] = harvest.picked.map((img, i) => ({
      bytes: img.bytes,
      mime: img.mime,
      name: `web-image-${i + 1}`,
      fallbackText: `网页配图 ${i + 1}${img.alt ? `：${img.alt}` : ''}（${img.url}）`,
    }));
    return { text: `${text}\n\n${lines.join('\n')}`, ...(blobs.length ? { blobs } : {}) };
  }

  /** 浏览器读成功：正文 + 视频封面 / 首屏截图（只在浏览器路径拿得到）。 */
  private browserPageOutcome(digest: PageDigest, maxChars: number, ceiling: number, withImages: boolean): ToolOutcome {
    const blobs: BlobInput[] = !withImages
      ? []
      : (digest.blobs ?? []).map((blob) => ({
          bytes: blob.bytes,
          mime: blob.mime,
          name: blob.name,
          fallbackText: blob.name === 'web-video-cover'
            ? '网页里视频的封面'
            : blob.name === 'web-screen' ? '网页首屏截图' : blob.name,
        }));
    const notes: string[] = [];
    if (!withImages && digest.hasVideo) notes.push('（页面里有视频，要不要封面？bvp_read_page { url, media: "video" }）');
    if (withImages && digest.hasVideo) notes.push('（页面里有视频，这是封面；要看得用它自己的播放器）');
    if (withImages && digest.screenShot) notes.push('（正文里图少，附了一张首屏截图）');
    const text = this.renderPage(digest.title, digest.url, digest.text, maxChars, ceiling)
      + (notes.length ? `\n\n${notes.join('\n')}` : '');
    return { text, ...(blobs.length ? { blobs } : {}) };
  }

  /** 从这个地址在这只浏览器里会带的 cookie；B 站以本地登录 jar 为准。 */
  private async cookieHeaderForRead(url: URL): Promise<string> {
    if (/(^|\.)bilibili\.com$/i.test(url.hostname)) {
      try { return this.jar.header(); } catch { return ''; }
    }
    // 2026-10-30：非 bilibili 的站也先从 jar 取（主人登录后被回收进来的 cookie）；
    // 以前浏览器一关这里就返回空，等于白回收。
    try {
      const fromJar = this.jar.headerFor(url.hostname);
      if (fromJar) return fromJar;
    } catch { /* 读不到就用浏览器的 */ }
    if (!this.browser.connected) return '';
    return this.browser.cookieHeaderFor(url.href);
  }

  /** 后台读回来的正文按配置截过；回执末尾要告诉模型哪里断了。 */
  private pageTruncated(text: string, maxChars: number): boolean {
    return Array.from(text).length >= maxChars;
  }

  /** 读页回执：标题、最终地址、正文；被截断时在末尾说清楚。 */
  private renderPage(title: string, url: string, text: string, maxChars: number, ceiling: number): string {
    const head = `《${title || '(无标题)'}》\n${url}`;
    const tail = this.pageTruncated(text, maxChars) ? `\n\n(只给了前 ${maxChars} 字;要更多就把 maxChars 调大,上限 ${ceiling})` : '';
    return `${head}\n\n${text}${tail}`;
  }

  /**
   * 请主人帮忙：推一条事件，让桌宠自己用一句话说清楚，不要贴链接、不要编正文。
   * 同一个地址十分钟内只提醒一次，避免模型被拒后反复调用把桌面刷爆。
   */
  private async askOwnerToRead(url: string, reason: string, needLogin: boolean, needsJs: boolean): Promise<boolean> {
    if (!this.host) return false;
    const last = this.readAsks.get(url) ?? 0;
    if (Date.now() - last < 10 * 60_000) return false;
    const what = needLogin
      ? '这个网页要登录（或者要过人机验证）才能读'
      : needsJs
        ? '这个网页的正文要靠浏览器/JavaScript 才能显示'
        : '这个网页用后台方式读不到正文';
    try {
      await this.host.pushEvent({
        type: 'bili-video-pro.read-page',
        ts: nowIso(this.opts.timezone),
        source: this.id,
        origin: 'internal',
        text: `（读网页没读成：${reason}）\n地址：${url}\n去跟主人说一句：${what}，问他现在方便不方便去那只 B 站浏览器里登录一下（或过一下验证）；弄好了让他跟你说一声，你再读一次。**不要贴链接、不要猜网页内容、不要说你已经读到了。**主人处理完之前，别对同一个地址反复试。`,
        senderKey: 'bili-video-pro:read-page',
        meta: { url, reason, needLogin, needsJs },
      });
    } catch (err) {
      this.ev({ ev: 'page.fail', lvl: 'error', code: codeOf(err), where: 'readPage', note: '提醒主人失败' });
      return false;
    }
    this.readAsks.set(url, Date.now());
    // 只留最近 100 个地址，别让这张表一直长
    if (this.readAsks.size > 100) {
      for (const key of this.readAsks.keys()) {
        this.readAsks.delete(key);
        if (this.readAsks.size <= 80) break;
      }
    }
    this.ev({ ev: 'page.ask', ms: 0, where: 'readPage', note: needLogin ? '登录/验证' : needsJs ? 'JS' : '其他' });
    return true;
  }

  /**
   * 2026-12-02：批准/拒绝一条待发的评论（commentAskOwner 开着时的放行闸）。
   * list 看待批的；approve 取出登记的内容并直接发出；reject 清掉。
   */
  private async approveTool(args: Args): Promise<ToolOutcome> {
    const action = args.action === 'reject' || args.action === 'list' ? args.action : 'approve';
    const pending = this.share?.pendingList() ?? [];
    if (action === 'list') {
      if (!pending.length) return { text: '没有等着批准的评论。' };
      const lines = pending.map((p) => `- ${p.bvid}：${p.text.slice(0, 120)}`);
      return { text: `待主人批准的评论 ${pending.length} 条：\n${lines.join('\n')}\n\n同意就 bvp_approve { action:"approve", bvid }，拒绝用 action:"reject"。` };
    }
    const bvid = String(args.bvid ?? '').trim();
    // 2026-12-08 修（用户实测）：pending key 可能是 `BV…#replyN`——面板让人复制的就是它，
    // 校验不能再只认纯 BV。approve/reject 都交给 share.approve 的前缀匹配处理。
    if (!/^(BV[0-9A-Za-z]{10})(#reply\d+)?$/.test(bvid) && !/^[0-9A-Za-z#]+$/.test(bvid)) return { text: '[bvp_approve] bvid 格式不对（先 action:"list" 看看有哪几条，复制那行的标识）', failed: true };
    if (action === 'reject') {
      const dropped = this.share?.approve(bvid) ?? null;
      if (dropped === null) return { text: `没有 ${bvid} 的待批评论。` };
      this.ev({ ev: 'share.reject', where: 'reply/add', note: bvid });
      return { text: `已拒绝并清掉 ${bvid} 的待发评论。` };
    }
    const text = this.share?.approve(bvid) ?? null;
    if (text === null) return { text: `没有 ${bvid} 的待批评论。`, failed: true };
    const r = await (this.share?.comment(bvid, text, undefined, undefined, true) ?? Promise.resolve('分享模块没初始化'));
    return { text: `[已批准] ${r}` };
  }

  /**
   * bvp_agent：把一条高层任务交给 browser-use 代理，在陪看窗口里执行。
   * 代理通过 CDP 接管同一只浏览器；没有 CDP 地址的引擎（ego / Firefox / WebKit）直接说明不可用。
   */
  private async runAgent(args: Args): Promise<ToolOutcome> {
    const agentCfg = this.cfg.agent;
    if (!agentCfg || agentCfg.enabled !== true) {
      return { text: '[Agent 没执行] 先在设置 → 陪看 → Agent 里开启 Agent 能力，并填好模型密钥。', failed: true };
    }
    const task = String(args.task ?? '').trim();
    if (!task) return { text: '[Agent 没执行] task 不能为空。', failed: true };
    if (!this.browser.connected) {
      try {
        await this.openBrowser('bot');
      } catch (err) {
        return { text: `[Agent 没执行] 浏览器没开起来：${(err as Error).message}`, failed: true };
      }
    }
    const cdpUrl = this.browser.cdpEndpoint?.() ?? null;
    if (!cdpUrl) {
      return { text: '[Agent 没执行] 当前浏览器引擎不提供调试地址（ego / Firefox / WebKit 不行）；换成 chrome 或 playwright-chromium 引擎再用。', failed: true };
    }
    const started = Date.now();
    this.ev({ ev: 'agent.run', where: 'browser-use', note: task.slice(0, 60) });
    const out = await runBrowserUseAgent({ task, cdpUrl, settings: agentCfg, maxSteps: Number(args.maxSteps) });
    this.ev({ ev: 'agent.done', lvl: out.ok ? 'info' : 'warn', ms: Date.now() - started, where: 'browser-use', note: out.ok ? 'ok' : out.text.slice(0, 80) });
    return out.ok ? { text: out.text } : { text: out.text, failed: true };
  }

  /**
   * 读「回复我的」：谁在评论里回了她。不开窗口、不动页面，只走两个接口。
   * 没登录、超时、被拦都回一句人话；不抛异常。
   */
  private async inboxTool(args: Args): Promise<ToolOutcome> {
    const max = clampInt(args.max, 10, 1, 30);
    const timeoutMs = clampInt(this.cfg.inbox?.timeoutMs, 15000, 2000, 60000);
    const started = Date.now();
    try {
      const r = await readInbox(this.jar, { max, timeoutMs });
      if (r.reason) {
        this.ev({ ev: 'inbox.fail', lvl: 'warn', ms: Date.now() - started, where: 'msgfeed/reply', note: r.reason });
        const hint = /登录/.test(r.reason) ? '去设置里「B 站授权」扫码登录一下，再让我看。' : '过一会儿再试一次。';
        return { text: `[bvp_inbox 没读到] ${r.reason}。${hint}`, failed: true };
      }
      this.ev({ ev: 'inbox.read', ms: Date.now() - started, where: 'msgfeed/reply', note: `${r.items.length} 条，未读 ${r.unread}` });
      return { text: renderInbox(r) };
    } catch (err) {
      this.ev({ ev: 'inbox.fail', lvl: 'error', ms: Date.now() - started, code: codeOf(err), where: 'msgfeed/reply', note: '读回复出错' });
      return { text: `[bvp_inbox 没读到] 读回复时出错了（${(err as Error).message}）。过一会儿再试。`, failed: true };
    }
  }

  /** 2026-11-01：B 站私信——看、读、回。 */
  private async dmTool(args: Args): Promise<ToolOutcome> {
    const action = args.action === 'read' || args.action === 'send' ? args.action : 'list';
    const timeoutMs = clampInt(this.cfg.inbox?.timeoutMs, 15000, 2000, 60000);
    const started = Date.now();
    try {
      if (action === 'list') {
        const max = clampInt(args.max, 5, 1, 20);
        const r = await listDmSessions(this.jar, { max, timeoutMs });
        if (r.reason) {
          this.ev({ ev: 'dm.fail', lvl: 'warn', ms: Date.now() - started, where: 'dm/list', note: r.reason });
          const hint = /登录/.test(r.reason) ? '去设置里「B 站授权」扫码登录一下。' : '过一会儿再试。';
          return { text: `[bvp_dm 没读到] ${r.reason}。${hint}`, failed: true };
        }
        this.ev({ ev: 'dm.list', ms: Date.now() - started, where: 'dm/list', note: `${r.items.length} 个会话` });
        return { text: renderDmList(r) };
      }

      const talkerId = clampInt(args.talkerId, 0, 1, Number.MAX_SAFE_INTEGER);
      if (!talkerId) return { text: '[bvp_dm] 要给我 talkerId（先 action:"list" 看一眼）', failed: true };

      if (action === 'read') {
        const size = clampInt(args.max, 20, 1, 50);
        const r = await readDmMessages(this.jar, talkerId, { size, timeoutMs });
        if (r.reason) {
          this.ev({ ev: 'dm.fail', lvl: 'warn', ms: Date.now() - started, where: 'dm/read', note: r.reason });
          return { text: `[bvp_dm 没读到] ${r.reason}。`, failed: true };
        }
        this.ev({ ev: 'dm.read', ms: Date.now() - started, where: 'dm/read', note: `${r.items.length} 条` });
        return { text: renderDmMessages(talkerId, r) };
      }

      // action === 'send'
      const text = typeof args.text === 'string' ? args.text : '';
      const r = await sendDm(this.jar, talkerId, text, { timeoutMs });
      if (!r.ok) {
        this.ev({ ev: 'dm.fail', lvl: 'warn', ms: Date.now() - started, where: 'dm/send', note: r.reason ?? '未知' });
        return { text: `[bvp_dm 没发出去] ${r.reason ?? '未知原因'}。`, failed: true };
      }
      this.ev({ ev: 'dm.send', ms: Date.now() - started, where: 'dm/send', note: `to ${talkerId}` });
      return { text: `已私信 UID ${talkerId}：${String(text).slice(0, 60)}` };
    } catch (err) {
      this.ev({ ev: 'dm.fail', lvl: 'error', ms: Date.now() - started, code: codeOf(err), where: 'dm', note: '私信操作抛错' });
      return { text: `[bvp_dm] 出错了（${(err as Error).message}）。过一会儿再试。`, failed: true };
    }
  }

  /* ---------- prompt & WebUI ---------- */

  private stateLine(): string {
    const v = this.video;
    const pb = this.lastPlayback;
    switch (this.mode) {
      case 'idle': return this.startError ? `浏览器没开起来(${this.startError})` : '浏览器窗口没开(WebUI 面板或 bvp_browser 可以打开)';
      case 'browsing': return v ? `停在视频页《${v.title}》,没有播放` : `逛页面,${this.browser.url() || '空白'}`;
      case 'watching': return `正在看《${v?.title ?? ''}》,${fmt(pb?.t ?? 0)} / ${fmt(v?.duration ?? pb?.duration ?? 0)}`;
      case 'paused': return `《${v?.title ?? ''}》暂停在 ${fmt(pb?.t ?? 0)}`;
    }
  }

  envPromptVars(): Record<string, string> {
    return {
      'bilibiliVideo.identity': this.identity.isLogin ? `已登录,账号「${this.identity.uname ?? ''}」` : '未登录(看不到需要登录的清晰度和字幕;主人扫码或在 B 站窗口里登录一次即可,cookie 会自动带回来)',
      'bilibiliVideo.state': this.stateLine(),
      'bilibiliVideo.intervalSec': String(this.cfg.observe.minIntervalSec),
      'bilibiliVideo.stallSec': String(this.cfg.playback.stallSec),
      // 2026-12-09：用户自定义的评论写法提示词——只给自主评论（觉得有意思才评的那条）用，
      // 回复别人的评论按鱼自己的喜好、不套提示词（主人定的边界）。空时输出占位说明的替代句。
      'bilibiliVideo.replyStyleHint': this.cfg.share?.replyStyleHint?.trim()
        ? `主人的写法喜好：${this.cfg.share.replyStyleHint.trim()}`
        : '（主人没有特别要求写法——按你自己的喜好写。）',
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = language === 'en';
    const auth = this.qr.current;
    const selfOn = [this.cfg.selfText.enabled ? (en ? 'text' : '文字') : '', this.cfg.selfFrames.enabled ? (en ? 'frames' : '画面') : ''].filter(Boolean);
    return {
      label: en ? 'Bilibili video feed' : '陪看',
      lamps: [
        { label: en ? 'Sign-in' : '登录', state: this.identity.isLogin ? 'online' : auth.status === 'pending' || auth.status === 'scanned' ? 'loading' : 'offline', hint: this.identity.isLogin ? this.identity.uname : auth.detail ?? (en ? 'not signed in; signing in inside the Bilibili window works too' : '未登录;在 B 站窗口里登录一次也会自动带回来') },
        { label: en ? 'Browser' : '浏览器', state: this.browser.connected ? 'online' : this.startError ? 'error' : 'offline', hint: this.startError ?? (this.browser.connected ? this.browser.url() : en ? 'closed; open it from the watch-together panel' : '没开;在「一起看」里打开') },
        { label: en ? 'Playback' : '播放', state: this.mode === 'watching' ? 'online' : 'offline', hint: this.stateLine() },
      ],
      badges: [
        { label: en ? 'Window' : '窗口', value: this.mode === 'idle' ? (en ? 'closed' : '关着') : (en ? 'open' : '开着'), tone: this.mode === 'idle' ? 'off' : 'on' },
        { label: en ? 'Self watch' : '自己看', value: selfOn.length ? selfOn.join(' + ') : (en ? 'off' : '都关着'), tone: selfOn.length ? 'on' : 'off' },
        { label: en ? 'Scenes' : '观察帧', value: this.sceneCount, tone: 'plain' },
      ],
      panels: [
        { id: 'selfwatch', title: en ? 'Self watch' : '自己看', description: '不打开浏览器，按排期自己挑视频看：可只看文字，也可抽几帧看画面。' },
        { id: 'auth', title: en ? 'Bilibili sign-in' : 'B 站授权', description: en ? 'Scan the QR code with the bilibili app.' : '用手机 B 站扫码登录;登录态存在数据目录里,每次开浏览器自动带上。', getMethods: ['qr'] },
        { id: 'player', title: en ? 'Watch together' : '一起看', description: en ? 'Open a real bilibili window and watch together.' : '开一个真的 B 站窗口，你俩看同一个画面。', getMethods: ['montage'] },
      ],
      invoke: (panel, method, args) => this.invoke(panel, method, args),
      config: BILI_VIDEO_PRO_CONFIG_GROUPS,
      promptDocs: [{
        key: `worlds.${BILI_VIDEO_PRO_ID}.envPrompt`,
        title: '陪看 · 环境提示词',
        description: '两种状态、观察帧的读法、看视频时的说话约定。',
        path: ENV_PROMPT_FILE,
        role: 'envPrompt',
        vars: [
          { name: 'bilibiliVideo.identity', description: '登录身份' },
          { name: 'bilibiliVideo.state', description: '现在在逛页面还是在看哪个视频' },
          { name: 'bilibiliVideo.intervalSec', description: '观察帧最短间隔(秒)' },
          { name: 'bilibiliVideo.stallSec', description: '卡住判定时长(秒)' },
        ],
      }],
      storage: [{
        key: 'cookies',
        label: en ? 'Sign-in cookies' : '登录 cookie',
        kind: 'disk',
        location: this.jar.path,
        danger: true,
        note: en ? 'Signs the browser out.' : '清除后浏览器退回未登录。',
        stat: () => (this.jar.load().length ? `${this.jar.load().length} 个` : '空'),
        clear: async () => {
          this.qr.logout();
          this.identity = { isLogin: false };
          this.sessdata = '';
          // 窗口里不清的话,下一轮自动回收会把登录态又带回来
          await this.browser.clearCookies();
          return '已清除';
        },
      }],
    };
  }

  /** 分享一个视频：评论 + 在桌面上说一句。两件事可以分开做。 */
  private async shareVideo(a: Args): Promise<ToolOutcome> {
    // 2026-12-08：查评论历史——回复旧 @ 前先看自己评过什么，避免重复评论。
    if (a.action === 'history') {
      return { text: this.share?.commentHistory(Number(a.limit) || 20) ?? '分享模块没初始化。' }
    }
    const bvid = String(a.bvid ?? '').trim();
    const text = String(a.text ?? '').trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) return { text: 'BV 号看起来不对。' };
    const notes: string[] = [];
    // 2026-12-02：root 给了 = 回复别人的评论。
    const root = Number.isFinite(Number(a.root)) && Number(a.root) > 0 ? Number(a.root) : undefined;
    if (!root && a.comment !== false) {
      // 2026-12-03（issue#4 JohnYuXY）：自主评论分支——0.3.2 加回复闸重构时被我弄丢了，
      // 导致不带 root 的 bvp_share 只执行桌面提醒、评论永远发不出（连 pending 都没有）。
      // 现在恢复：档位 off 交由 comment() 自己挡（blockReason 会说清去哪开）。
      const r = await (this.share?.comment(
        bvid,
        text,
        typeof a.image === 'string' ? a.image : undefined,
        a.mention === true,
      ) ?? Promise.resolve('分享模块没初始化'));
      notes.push(r);
    }
    // 2026-12-02 晚（主人定的回复闸）：回复走 replyMode 三档 + 每线程次数 + 超限吐槽。
    if (root && a.comment !== false) {
      const who = String(a.replyTo ?? '有人');
      const threadRoot = Number.isFinite(Number(a.rootThread)) && Number(a.rootThread) > 0 ? Number(a.rootThread) : root;
      const gate = this.share?.replyGate(threadRoot, root, who) ?? null;
      if (gate === 'overlimit') {
        // 彩蛋：超限不机械拒绝——推一条吐槽给主人，措辞由鱼自己发挥，问要不要回。
        await this.host?.pushEvent({
          type: 'bili-video-pro.interaction',
          ts: nowIso(this.opts.timezone),
          source: this.id,
          origin: 'internal',
          text: `那个 ${who} 又回复你了（这个对话里你已经回过 ${Number(this.cfg.share?.replyMaxPerUser ?? 3)} 次了）。`
            + ` 这回他说：「${text.slice(0, 120)}」——要不要再回他一回，你说了算；不回也没关系，用 bvp_approve 的 action:"list" 能看到这条请求。`,
          senderKey: 'bili-video-pro:notify',
          meta: { kind: 'overlimit', bvid, root, threadRoot, who, text },
        });
        notes.push(`已到回复上限（${Number(this.cfg.share?.replyMaxPerUser ?? 3)} 次），这条没发；已跟主人提了一嘴，他点头你再回。`);
      } else if (gate) {
        notes.push(gate);
      } else {
        // 可回：请示开着时走 pending（回复也请示），否则直接发并记账。
        const askOwner = this.cfg.share?.commentAskOwner === true;
        const r = askOwner
          ? (() => { this.share?.addPending(`${bvid}#reply${root}`, text); return '评论前要先问主人（commentAskOwner 开着）：这条回复已登记待批——转给主人请示，他 bvp_approve { bvid } 放行（bvid 填这条待批的标识）才真正发出去。' })()
          : await (this.share?.comment(bvid, text, undefined, a.mention === true, false, root) ?? Promise.resolve('分享模块没初始化'));
        if (!askOwner && r.includes('已评论')) this.share?.markReplied(threadRoot, root, who);
        notes.push(r);
      }
    }
    if (a.tell !== false && this.host && !root) {
      const last = this.selfWatch?.status?.();
      const title = last?.lastBvid === bvid ? last.lastTitle : null;
      await this.host.pushEvent({
        type: 'bili-video-pro.share',
        ts: nowIso(this.opts.timezone),
        source: this.id,
        origin: 'internal',
        text: '（你自己挑的视频觉得有意思）' + (title ? `《${title}》` : bvid) +
          '：想跟主人说就直接说一句，**别说地址、别贴链接**；如果评论里 @ 了他，可以说「已经艾特你了，去看」。纯分享也行，不用每次都提链接。',
        senderKey: 'bili-video-pro:share',
        meta: { bvid, told: true },
      });
      notes.push('已在桌面提醒');
    }
    return { text: notes.join('；') || '什么都没做' };
  }

  private async invoke(panel: string, method: string, args?: unknown): Promise<unknown> {
    if (panel === 'auth') {
      if (method === 'state') {
        const s = this.qr.current;
        return {
          status: s.status, detail: s.detail ?? null, startedAt: s.startedAt ?? null, uname: this.identity.uname ?? null,
          isLogin: this.identity.isLogin, expiresAt: this.jar.expiresAt()?.toISOString() ?? null,
          browserOpen: this.browser.connected, cookies: this.jar.load().length,
        };
      }
      if (method === 'start') { await this.qr.start(); return { ok: true }; }
      if (method === 'login') return { message: await this.openLoginPage() };
      if (method === 'harvest') {
        const r = await this.harvestFromBrowser({ replace: true, quiet: true });
        const who = this.identity.isLogin ? `已登录${this.identity.uname ? `(账号「${this.identity.uname}」)` : ''}` : '窗口里没有登录态';
        return {
          message: this.browser.connected ? `从浏览器收回 ${r.count} 个 cookie,${who}。` : '浏览器窗口没开,先在窗口里登录一次。',
          isLogin: this.identity.isLogin, uname: this.identity.uname ?? null, cookies: r.count,
        };
      }
      if (method === 'logout') {
        this.qr.logout(); this.identity = { isLogin: false }; this.sessdata = '';
        // 窗口里还留着登录态的话,下一轮回收会把它又带回来:让浏览器也退掉
        await this.browser.clearCookies();
        return { ok: true };
      }
      if (method === 'refresh') { await this.refreshIdentity(); return { isLogin: this.identity.isLogin, uname: this.identity.uname ?? null }; }
      if (method === 'qr') {
        const text = this.qr.current.qrText;
        if (!text) throw new Error('没有待扫的二维码');
        const png = await QRCode.toBuffer(text, { type: 'png', width: 320, margin: 1 });
        return { $binary: { mime: 'image/png', base64: png.toString('base64') } };
      }
    }
    if (panel === 'selfwatch') {
      if (method === 'state') return this.selfWatch?.status() ?? { mode: 'off' };
      if (method === 'run') {
        const raw = Array.isArray(args) ? (args[0] as Record<string, unknown> | undefined) : (args as Record<string, unknown> | undefined)
        const want = raw?.mode === 'frames' ? 'frames' : raw?.mode === 'text' ? 'text' : undefined
        const n = Number(raw?.frames)
        const wantFrames = Number.isFinite(n) && n > 0 ? n : undefined
        return { message: await (this.selfWatch?.watchNow(true, want, wantFrames) ?? Promise.resolve('自看未初始化')) }
      }
    }
    if (panel === 'player') {
      if (method === 'state') {
        return { mode: this.mode, state: this.stateLine(), url: this.browser.url(), video: this.video ? { title: this.video.title, owner: this.video.owner, duration: this.video.duration, bvid: this.video.bvid } : null, playback: this.lastPlayback, samples: this.samples.length, danmaku: this.danmaku.size, subtitle: this.subtitleLabel || null, scenes: this.sceneCount, lastMontageAt: this.lastMontage?.at ?? null, lastMontageCells: this.lastMontage?.cells ?? 0, login: this.identity.isLogin, uname: this.identity.uname ?? null };
      }
      if (method === 'montage') {
        if (!this.lastMontage) throw new Error('还没有观察帧');
        return { $binary: { mime: 'image/jpeg', base64: this.lastMontage.jpeg.toString('base64') } };
      }
      if (method === 'browser-open') return { message: await this.openBrowser('operator') };
      if (method === 'browser-close') return { message: await this.closeBrowser('operator') };
    }
    throw new Error(`未知方法 ${panel}/${method}`);
  }
}

function listText(list: readonly ListEntry[]): string {
  return list.map((e) => `${e.n}. ${e.text} [${e.bvid}]`).join('\n');
}

/** mm:ss, or h:mm:ss past an hour. */
export function fmt(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(r).padStart(2, '0')}`;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

/** 配置里的整数夹到范围内；读不到就给默认值。 */
function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** 可选区间参数：三者都能省略，只有给了 fromSec / toSec 才算「只看这一段」。 */
function zoomOf(a: Args): { fromSec?: number; toSec?: number; cells?: number } {
  const num = (v: unknown): number | undefined => {
    if (v === null || v === undefined || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const out: { fromSec?: number; toSec?: number; cells?: number } = {};
  const fromSec = num(a.fromSec);
  const toSec = num(a.toSec);
  const cells = num(a.cells);
  if (fromSec !== undefined) out.fromSec = Math.max(0, fromSec);
  if (toSec !== undefined) out.toSec = Math.max(0, toSec);
  if (cells !== undefined) out.cells = Math.max(1, Math.min(9, Math.round(cells)));
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 只留错误码：日志里不放异常原文，免得把标题、地址带进去。 */
function codeOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && code !== '') return code;
  if (err instanceof Error && err.name !== '' && err.name !== 'Error') return err.name;
  return 'EUNKNOWN';
}

