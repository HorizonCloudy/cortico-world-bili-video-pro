/**
 * The ego engine: the same Bilibili window, but driven through ego lite's agent
 * CLI instead of CDP.
 *
 * ego has no long-lived connection an extension can hold: a "round" is one
 * `ego-browser nodejs` process that runs a script against the browser and
 * exits, while the TaskSpace (workspace) and its Pages outlive the process.
 * So the engine keeps one long round alive as a bridge: the generated script
 * owns the TaskSpace and loops over a command file, and the World talks to it
 * through JSON lines on disk (cmd.jsonl / res.jsonl). CDP events (network
 * bodies, navigations) are drained inside that same round and forwarded as
 * events, because a CDP session does not survive a round.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readSync, closeSync, fstatSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Logger } from 'cortico/core/types.ts';
import {
  BrowserRefusal,
  type BrowserEngine,
  type ListEntry,
  type Playback,
  type Sample,
  type VideoInfo,
  type VideoBrowserOptions,
} from './browser.ts';
import { cookieFromDevtoolsAny, wantsCookieDomain, type DevtoolsCookie, type StoredCookie } from './login.ts';
import { decodeDanmakuSegment, parseSubtitle, type Danmaku, type SubtitleLine } from './danmaku.ts';
import { cookieHeaderFor as cookieHeader } from './http-read.ts';
import { resolveFfmpeg } from './platform.ts';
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

const EVAL_TIMEOUT_MS = 10_000;
const NAV_TIMEOUT_MS = 30_000;
/** How long after a World goto main-frame navigations still count as the World's. */
const OWN_NAV_WINDOW_MS = 6000;
const READY_TIMEOUT_MS = 30_000;
const RES_POLL_MS = 25;
/** How often the bridge drains CDP events; commands run concurrently, not behind it. */
const EVENT_TICK_MS = 100;
const QUIT_TIMEOUT_MS = 5_000;
const SPACE_NAME = 'bili-video-pro';
const PAGE_LABEL = 'p1';

/* ------------------------------------------------------------------ */
/* Bridge script (runs inside ego, kept dependency-free on purpose)    */
/* ------------------------------------------------------------------ */

interface BridgeScriptConfig {
  spaceName: string;
  pageLabel: string;
  cmdFile: string;
  resFile: string;
  uposHost: string;
  tickMs: number;
  eventTickMs: number;
}

/**
 * The script the long round runs. It must stand alone: ego's Node runtime
 * gets no imports from this package, so everything it needs is inlined.
 */
function bridgeScript(cfg: BridgeScriptConfig): string {
  const config = JSON.stringify(cfg);
  return `import * as fs from "node:fs";

const cfg = ${config};
const out = (o) => fs.appendFileSync(cfg.resFile, JSON.stringify(o) + "\\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withTimeout(p, ms, what) {
  if (!ms) return await p;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(what + "：页面 " + Math.round(ms / 1000) + " 秒没有应答")), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ---- the pet's own workspace; a space outlives the round ----
const spaces = await listTaskSpaces();
const entry = spaces.find((s) => s.name === cfg.spaceName);
let task;
if (!entry) task = await createTaskSpace(cfg.spaceName);
else if (entry.ownership === "user") task = await claimTaskSpace(cfg.spaceName);
else if (entry.ownership === "agentDelegatedToUser") task = await takeOverTaskSpace(cfg.spaceName);
else task = await useTaskSpace(cfg.spaceName);

let page = task.page(cfg.pageLabel);

async function attach(p) {
  // Intercept only what the World reads: danmaku segments and player-info
  // responses (for the subtitle list), plus the segment CDN when mirrored.
  // Network.enable would stream every request of a video page; Fetch pauses
  // just these, so draining events stays cheap.
  const patterns = [
    { urlPattern: "*seg.so*", requestStage: "Response" },
    { urlPattern: "*://*/x/player/*", requestStage: "Response" },
  ];
  if (cfg.uposHost) patterns.push({ urlPattern: "*://upos-*.bilivideo.com/*", requestStage: "Request" });
  await p.cdp("Fetch.enable", { patterns }).catch(() => {});
}

await attach(page);
out({ ev: "ready", spaceId: task.spaceId, url: await page.url().catch(() => "") });

// ---- CDP events: response bodies, navigations, segment CDN mirror ----
let mainFrameId = "";
try {
  mainFrameId = (await page.cdp("Page.getFrameTree"))?.frameTree?.frame?.id ?? "";
} catch {}

async function handleEvents(p) {
  const events = await p.events();
  for (const e of events) {
    const m = e.method;
    if (m === "Page.frameNavigated") {
      const frame = e.params?.frame;
      if (frame && !frame.parentId) out({ ev: "navigated", url: frame.url });
    } else if (m === "Page.navigatedWithinDocument") {
      // SPA navigations (clicking a recommended video) fire only this one
      if (!mainFrameId || e.params?.frameId === mainFrameId) out({ ev: "navigated", url: e.params?.url ?? "" });
    } else if (m === "Fetch.requestPaused") {
      const req = e.params;
      const url = req.request.url;
      const atResponse = req.responseStatusCode !== undefined;
      if (atResponse && (/seg\\.so/.test(url) || /\\/x\\/player\\/(wbi\\/)?v2\\?/.test(url))) {
        try {
          const r = await p.cdp("Fetch.getResponseBody", { requestId: req.requestId });
          out({ ev: "body", url, body: r.body, b64: r.base64Encoded ? 1 : 0 });
        } catch {}
        await p.cdp("Fetch.continueRequest", { requestId: req.requestId }).catch(() => {});
      } else if (cfg.uposHost && /upos-/.test(url)) {
        let target = url;
        try {
          const u = new URL(url);
          u.host = cfg.uposHost;
          target = u.toString();
        } catch {}
        await p.cdp("Fetch.continueRequest", { requestId: req.requestId, url: target }).catch(() => {});
      } else {
        await p.cdp("Fetch.continueRequest", { requestId: req.requestId }).catch(() => {});
      }
    }
  }
}

// ---- commands ----
let running = true;
async function run(cmd) {
  switch (cmd.op) {
    case "goto": {
      try {
        await page.goto(cmd.url, { waitUntil: "domcontentloaded", timeout: cmd.timeoutMs });
      } catch (err) {
        // A page that keeps loading after the document committed is not a failure.
        if (!/navigation committed/i.test(String((err && err.message) || err))) throw err;
      }
      return { url: await page.url().catch(() => cmd.url) };
    }
    case "evaluate": {
      const value = await withTimeout(page.evaluate(cmd.expr), cmd.timeoutMs, "执行页面脚本");
      return value === undefined ? null : value;
    }
    case "screenshot": {
      const path = await page.screenshot({ path: cmd.path, fullPage: !!cmd.fullPage });
      return { path, url: await page.url().catch(() => ""), title: await page.title().catch(() => "") };
    }
    case "cdp": {
      return await page.cdp(cmd.method, cmd.params ?? {});
    }
    case "waitSelector": {
      await page.waitForSelector(cmd.selector, { timeout: cmd.timeoutMs ?? 15000 });
      return true;
    }
    case "tabs": {
      const tabs = await task.tabs();
      return tabs.map((t) => ({ label: t.label ?? null, title: t.title ?? "", url: t.url ?? "", active: !!t.active, openedBy: t.openedBy ?? null, targetId: t.targetId ?? null }));
    }
    case "pageInfo": {
      return { label: page.label ?? null, targetId: page.targetId ?? null, url: await page.url().catch(() => ""), title: await page.title().catch(() => "") };
    }
    case "usePage": {
      page = task.page(cmd.label);
      await attach(page);
      return { label: cmd.label, url: await page.url().catch(() => "") };
    }
    case "newPage": {
      page = await task.newPage();
      await attach(page);
      return { label: page.label ?? null, url: await page.url().catch(() => "") };
    }
    case "followVideo": {
      const tabs = await task.tabs();
      let found = null;
      for (const t of tabs) {
        const m = String(t.url ?? "").match(/\\/video\\/(BV[0-9A-Za-z]{10})/);
        if (m && t.page) found = { page: t.page, bvid: m[1], label: t.label ?? null, targetId: t.targetId ?? null, url: t.url ?? "" };
      }
      if (!found) return null;
      if (found.targetId !== page.targetId) {
        page = found.page;
        await attach(page);
      }
      return { bvid: found.bvid, label: found.label, url: await page.url().catch(() => found.url) };
    }
    case "handOff": {
      await task.handOff();
      return true;
    }
    case "finish": {
      await task.finish({ keep: cmd.keep ?? [] });
      return true;
    }
    case "quit": {
      running = false;
      return true;
    }
    default:
      throw new Error("unknown op: " + cmd.op);
  }
}

// ---- the event pump runs beside the command loop, but yields to commands ----
// The ego runtime serializes page operations, so a long body transfer in the
// pump would delay every command; commands come first, events right after.
let busy = 0;
const eventLoop = (async () => {
  while (running) {
    if (busy) {
      await sleep(20);
      continue;
    }
    try {
      await handleEvents(page);
    } catch (err) {
      const msg = String((err && err.message) || err);
      // a closed Page or a gone browser ends the bridge; the World hears "lost"
      if (/closed|disconnect|target|session|not connected/i.test(msg)) {
        out({ ev: "lost", reason: msg });
        running = false;
        return;
      }
    }
    await sleep(cfg.eventTickMs);
  }
})();

// ---- command loop: read only complete lines, keep the offset ----
let offset = 0;
while (running) {
  if (fs.existsSync(cfg.cmdFile)) {
    const size = fs.statSync(cfg.cmdFile).size;
    if (size > offset) {
      const fd = fs.openSync(cfg.cmdFile, "r");
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      fs.closeSync(fd);
      const lines = buf.toString("utf8").split("\\n");
      const tail = lines.pop();
      offset = size - Buffer.byteLength(tail);
      for (const line of lines) {
        if (!line.trim()) continue;
        let cmd;
        try { cmd = JSON.parse(line); } catch { continue; }
        const started = Date.now();
        busy += 1;
        try {
          const value = await run(cmd);
          out({ id: cmd.id, ok: true, value: value === undefined ? null : value, ms: Date.now() - started });
        } catch (err) {
          out({ id: cmd.id, ok: false, error: String((err && err.message) || err), ms: Date.now() - started });
        } finally {
          busy -= 1;
        }
        if (!running) break;
      }
    }
  }
  if (!running) break;
  await sleep(cfg.tickMs);
}
`;
}

/* ------------------------------------------------------------------ */
/* World side of the bridge                                            */
/* ------------------------------------------------------------------ */

export interface EgoBridgeOptions {
  /** Resolved ego-browser command. */
  command: string;
  /** Directory for the generated script and the JSON line files. */
  workDir: string;
  uposHost: string;
  log: () => Logger | null;
  onNavigated: (url: string) => void;
  onDanmaku: (list: Danmaku[]) => void;
  onSubtitleTracks: (cid: number, tracks: Array<{ lan: string; label: string; url: string }>) => void;
  onLost: () => void;
  /** Optional timing of each command: time the World waited, and time the bridge spent running it. */
  onCall?: (op: string, waitMs: number, execMs: number) => void;
}

/** The part of EgoBridge the engine uses; tests inject a fake. */
export interface BridgeLike {
  readonly connected: boolean;
  start(): Promise<void>;
  call<T>(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  stop(): Promise<void>;
}

/** One long ego round, spoken to over JSON lines on disk. */
export class EgoBridge implements BridgeLike {
  private child: ChildProcess | null = null;
  private alive = false;
  private starting: Promise<void> | null = null;
  private stopping = false;
  private nextId = 1;
  private readonly pending = new Map<number, { op: string; sentAt: number; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private resOffset = 0;
  private ready: { resolve: () => void; reject: (e: Error) => void } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private stderrTail = '';

  private readonly cmdFile: string;
  private readonly resFile: string;
  private readonly scriptFile: string;

  constructor(private readonly opts: EgoBridgeOptions) {
    this.cmdFile = join(opts.workDir, 'cmd.jsonl');
    this.resFile = join(opts.workDir, 'res.jsonl');
    this.scriptFile = join(opts.workDir, 'bridge.mjs');
  }

  get connected(): boolean {
    return this.alive;
  }

  async start(): Promise<void> {
    if (this.alive) return;
    this.starting ??= this.spawnRound().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async spawnRound(): Promise<void> {
    mkdirSync(this.opts.workDir, { recursive: true });
    writeFileSync(this.cmdFile, '');
    writeFileSync(this.resFile, '');
    this.resOffset = 0;
    writeFileSync(this.scriptFile, bridgeScript({
      spaceName: SPACE_NAME,
      pageLabel: PAGE_LABEL,
      cmdFile: this.cmdFile.replace(/\\/g, '/'),
      resFile: this.resFile.replace(/\\/g, '/'),
      uposHost: this.opts.uposHost,
      tickMs: RES_POLL_MS,
      eventTickMs: EVENT_TICK_MS,
    }), 'utf8');

    const url = pathToFileURL(this.scriptFile).href;
    const child = spawn(this.opts.command, ['nodejs', '-e', `await import(${JSON.stringify(url)})`], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    this.stopping = false;
    this.stderrTail = '';
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4096);
    });
    child.on('exit', (code) => this.onExit(code));

    const ready = new Promise<void>((resolve, reject) => { this.ready = { resolve, reject }; });
    this.pollTimer = setInterval(() => this.drain(), RES_POLL_MS);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new BrowserRefusal(`ego 桥接 ${READY_TIMEOUT_MS / 1000} 秒内没有就绪${this.stderrTail ? `：${this.stderrTail.trim().slice(-200)}` : ''}`)), READY_TIMEOUT_MS);
    });
    try {
      await Promise.race([ready, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private onExit(code: number | null): void {
    const wasAlive = this.alive;
    this.alive = false;
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    const err = new BrowserRefusal(`ego 桥接进程退出了（${code ?? '?'}）${this.stderrTail ? `：${this.stderrTail.trim().slice(-200)}` : ''}`);
    this.ready?.reject(err);
    this.ready = null;
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
    if (wasAlive && !this.stopping) this.opts.onLost();
  }

  private drain(): void {
    let fd: number;
    try {
      fd = openSync(this.resFile, 'r');
    } catch {
      return;
    }
    try {
      const size = fstatSync(fd).size;
      if (size <= this.resOffset) return;
      const buf = Buffer.alloc(size - this.resOffset);
      readSync(fd, buf, 0, buf.length, this.resOffset);
      const lines = buf.toString('utf8').split('\n');
      const tail = lines.pop() ?? '';
      this.resOffset = size - Buffer.byteLength(tail);
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        this.dispatch(msg);
      }
    } finally {
      closeSync(fd);
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    if (typeof msg.ev === 'string') {
      switch (msg.ev) {
        case 'ready':
          this.alive = true;
          this.ready?.resolve();
          this.ready = null;
          break;
        case 'navigated':
          if (typeof msg.url === 'string' && msg.url) this.opts.onNavigated(msg.url);
          break;
        case 'body':
          this.onBody(String(msg.url ?? ''), String(msg.body ?? ''), Number(msg.b64) === 1);
          break;
        default:
          break;
      }
      return;
    }
    const id = Number(msg.id);
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    this.opts.onCall?.(p.op, Date.now() - p.sentAt, Number(msg.ms ?? 0));
    if (msg.ok) p.resolve(msg.value ?? null);
    else p.reject(new BrowserRefusal(String(msg.error ?? 'ego 命令失败')));
  }

  /** Same split as browser.ts: danmaku segments and the player-info subtitle list. */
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
      const tracks = (j.data?.subtitle?.subtitles ?? [])
        .filter((s) => s.subtitle_url)
        .map((s) => ({ lan: s.lan ?? '', label: s.lan_doc ?? s.lan ?? '', url: s.subtitle_url!.startsWith('//') ? `https:${s.subtitle_url}` : s.subtitle_url! }));
      this.opts.onSubtitleTracks(cid, tracks);
    } catch { /* not the shape we read */ }
  }

  /** Runs one command; commands are serialized so the bridge sees them in order. */
  call<T>(op: string, args: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    const run = () => this.callOnce(op, args, timeoutMs) as Promise<T>;
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  private callOnce(op: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (!this.alive) return Promise.reject(new BrowserRefusal('ego 桥接没有连上'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserRefusal(`ego 命令 ${op} 超时（${Math.round(timeoutMs / 1000)} 秒）`));
      }, timeoutMs);
      this.pending.set(id, { op, sentAt: Date.now(), resolve, reject, timer });
      try {
        const fd = openSync(this.cmdFile, 'a');
        try {
          writeSync(fd, Buffer.from(JSON.stringify({ id, op, ...args }) + '\n', 'utf8'));
        } finally {
          closeSync(fd);
        }
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    try {
      if (this.alive) await this.call('quit', {}, QUIT_TIMEOUT_MS).catch(() => {});
      const child = this.child;
      if (child && child.exitCode === null) {
        const exited = new Promise<void>((r) => child.once('exit', () => r()));
        let timer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([exited, new Promise<void>((r) => { timer = setTimeout(r, QUIT_TIMEOUT_MS); })]);
        if (timer) clearTimeout(timer);
        if (child.exitCode === null) child.kill();
      }
    } finally {
      this.alive = false;
      this.child = null;
      this.stopping = false;
    }
  }
}

/* ------------------------------------------------------------------ */
/* The engine                                                          */
/* ------------------------------------------------------------------ */

const DEVTOOLS_TO_STORED = (cookies: DevtoolsCookie[], now: number): StoredCookie[] =>
  cookies.map((c) => cookieFromDevtoolsAny(c, now)).filter((c): c is StoredCookie => c !== null);

/**
 * ego lite as a BrowserEngine. Same page, same tools; the difference is how
 * commands reach it (see EgoBridge above).
 */
export class EgoVideoBrowser implements BrowserEngine {
  playerInfoCid = 0;
  private bridge: BridgeLike | null = null;
  private lastUrl = '';
  private lastNavUrl = '';
  private lastNavAt = 0;
  private ownNavUntil = 0;

  constructor(
    private readonly opts: VideoBrowserOptions,
    private readonly makeBridge: (opts: EgoBridgeOptions) => BridgeLike = (o) => new EgoBridge(o),
  ) {}

  private get cfg() { return this.opts.cfg.browser; }

  get connected(): boolean { return this.bridge?.connected ?? false; }

  private async ensureBridge(): Promise<BridgeLike> {
    if (!this.bridge) {
      this.bridge = this.makeBridge({
        command: resolveEgoCommand(this.cfg.egoCommand),
        workDir: join(this.opts.dataDir, 'bili-video-pro', 'ego'),
        uposHost: this.cfg.uposHost,
        log: this.opts.log,
        onNavigated: (url) => this.onNavigated(url),
        onDanmaku: (list) => this.opts.onDanmaku(list),
        onSubtitleTracks: (cid, tracks) => {
          this.playerInfoCid = cid;
          this.opts.onSubtitleTracks(cid, tracks);
        },
        onLost: () => this.opts.onLost(),
      });
    }
    if (!this.bridge.connected) await this.bridge.start();
    return this.bridge;
  }

  private onNavigated(url: string): void {
    const byWorld = Date.now() < this.ownNavUntil;
    if (url === this.lastNavUrl && Date.now() - this.lastNavAt < 10_000) return;
    this.lastNavUrl = url;
    this.lastNavAt = Date.now();
    this.lastUrl = url;
    this.opts.onNavigated(url, byWorld);
  }

  private async evalExpr<T>(expr: string, timeoutMs = EVAL_TIMEOUT_MS): Promise<T> {
    const bridge = await this.ensureBridge();
    return bridge.call<T>('evaluate', { expr, timeoutMs }, timeoutMs + 5000);
  }

  /* ---------- lifecycle ---------- */

  async stop(): Promise<void> {
    await this.bridge?.stop();
  }

  url(): string {
    return this.lastUrl;
  }

  /** ego's window is the app's; it exposes no CDP address to attach to. */
  cdpEndpoint(): string | null {
    return null;
  }

  async goto(url: string): Promise<void> {
    const bridge = await this.ensureBridge();
    await this.syncCookies(bridge).catch(() => {});
    this.ownNavUntil = Date.now() + OWN_NAV_WINDOW_MS;
    try {
      const r = await bridge.call<{ url?: string }>('goto', { url, timeoutMs: NAV_TIMEOUT_MS }, NAV_TIMEOUT_MS + 5000);
      if (r?.url) this.lastUrl = r.url;
    } catch (err) {
      throw new BrowserRefusal(`打不开 ${url}:${(err as Error).message}`);
    } finally {
      // The bridge drains CDP events only between commands, so the navigation
      // this goto caused can be reported right after it returned.
      this.ownNavUntil = Math.max(this.ownNavUntil, Date.now() + 2000);
    }
  }

  /* ---------- cookies ---------- */

  private async bridgeCookies(bridge: BridgeLike): Promise<StoredCookie[]> {
    const r = await bridge.call<{ cookies?: DevtoolsCookie[] }>('cdp', { method: 'Network.getAllCookies', params: {} }).catch(() => ({ cookies: [] }));
    return DEVTOOLS_TO_STORED(r?.cookies ?? [], Date.now() / 1000);
  }

  private async syncCookies(bridge: BridgeLike): Promise<void> {
    const fromBrowser = await this.bridgeCookies(bridge);
    if (fromBrowser.length) this.opts.jar.merge(fromBrowser);
    await this.injectJar(bridge);
  }

  private async injectJar(bridge: BridgeLike): Promise<void> {
    const cookies: Array<Record<string, unknown>> = [];
    for (const c of this.opts.jar.load()) {
      if (!c?.name || !c?.value || !c?.domain) continue;
      const expires = c.expires ? Number(c.expires) : 0;
      if (c.expires && (!Number.isFinite(expires) || expires <= 0)) continue;
      cookies.push({ name: String(c.name), value: String(c.value), domain: String(c.domain), path: String(c.path || '/'), secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly), ...(c.expires ? { expires } : {}) });
    }
    // One round trip per chunk, not per cookie: over the ego bridge every call
    // crosses a process boundary.
    const CHUNK = 50;
    for (let i = 0; i < cookies.length; i += CHUNK) {
      await bridge.call('cdp', { method: 'Network.setCookies', params: { cookies: cookies.slice(i, i + CHUNK) } }).catch(() => {});
    }
  }

  async harvestCookies(allowDomains: readonly string[] = []): Promise<StoredCookie[]> {
    const bridge = this.bridge;
    if (!bridge?.connected) return [];
    const all = await this.bridgeCookies(bridge);
    return all.filter((c) => wantsCookieDomain(c.domain, allowDomains));
  }

  async applyJar(): Promise<void> {
    const bridge = this.bridge;
    if (bridge?.connected) await this.injectJar(bridge).catch(() => {});
  }

  async clearCookies(): Promise<void> {
    const bridge = this.bridge;
    if (!bridge?.connected) return;
    const cookies = await this.harvestCookies().catch(() => []);
    for (const c of cookies) {
      await bridge.call('cdp', { method: 'Network.deleteCookies', params: { name: c.name, domain: c.domain, path: c.path } }).catch(() => {});
    }
  }

  async cookieHeaderFor(url: string): Promise<string> {
    const bridge = this.bridge;
    if (!bridge?.connected) return '';
    // http-read's header builder only reads name/value/domain/path/secure/expires,
    // which StoredCookie carries; the Cookie extras (size, session) are not used.
    return cookieHeader(await this.bridgeCookies(bridge) as unknown as Parameters<typeof cookieHeader>[0], url);
  }

  /* ---------- tabs ---------- */

  async followVideo(): Promise<string | null> {
    const bridge = this.bridge;
    if (!bridge?.connected) return null;
    const found = await bridge.call<{ bvid: string; url?: string } | null>('followVideo', {}).catch(() => null);
    if (!found) return null;
    if (found.url) this.lastUrl = found.url;
    return found.bvid;
  }

  /* ---------- the video page ---------- */

  async waitForVideo(ms = 15_000): Promise<boolean> {
    const bridge = await this.ensureBridge();
    return bridge.call('waitSelector', { selector: 'video', timeoutMs: ms }, ms + 5000).then(() => true).catch(() => false);
  }

  videoInfo(): Promise<VideoInfo | null> {
    return this.evalExpr<VideoInfo | null>(`(${VIDEO_INFO})()`).catch(() => null);
  }

  playback(): Promise<Playback | null> {
    if (!this.bridge?.connected) return Promise.resolve(null);
    return this.evalExpr<Playback | null>(`(${PLAYBACK})()`).catch(() => null);
  }

  qualityOptions(): Promise<Array<{ label: string; active: boolean }>> {
    return this.evalExpr<Array<{ label: string; active: boolean }>>(`(${QUALITY_OPTIONS})()`).catch(() => []);
  }

  setQuality(want: string): Promise<boolean> {
    return this.evalExpr<boolean>(`(${SET_QUALITY})(${JSON.stringify(want)})`).catch(() => false);
  }

  async setWebFullscreen(on: boolean): Promise<void> {
    const now = (await this.playback())?.webFullscreen ?? false;
    if (now === on) return;
    await this.evalExpr(`(${TOGGLE_WEB_FULLSCREEN})()`).catch(() => {});
  }

  async play(fromSec?: number): Promise<void> {
    await this.evalExpr(`(${PLAY})(${fromSec === undefined ? 'undefined' : JSON.stringify(fromSec)})`);
  }

  async pause(): Promise<void> {
    await this.evalExpr(`(${PAUSE})()`).catch(() => {});
  }

  clearEndedSeen(): void {
    void this.evalExpr(`(${CLEAR_ENDED_SEEN})()`).catch(() => {});
  }

  setAutoNext(off: boolean): Promise<{ ok: boolean; message: string }> {
    return this.evalExpr<{ ok: boolean; message: string }>(`(${SET_AUTO_NEXT})(${off})`, 20_000).catch((err) => ({ ok: false, message: String((err as Error).message).slice(0, 80) }));
  }

  async seek(sec: number): Promise<void> {
    await this.evalExpr(`(${SEEK})(${sec})`).catch(() => {});
  }

  sample(cellLong: number, cellShort: number, quality: number): Promise<Sample | null> {
    return this.evalExpr<Sample | null>(`(${SAMPLE_FRAME})(${cellLong}, ${cellShort}, ${quality})`).catch(() => null);
  }

  frame(maxW: number, maxH: number, quality: number, region?: { x: number; y: number; width: number; height: number }): Promise<{ jpeg: string; width: number; height: number; t: number } | null> {
    return this.evalExpr<{ jpeg: string; width: number; height: number; t: number } | null>(`(${LOOK_FRAME})(${maxW}, ${maxH}, ${quality}, ${JSON.stringify(region ?? null)})`).catch(() => null);
  }

  montage(cells: readonly string[], cols: number, rows: number, cellW: number, cellH: number, quality: number, labels: readonly string[] = []): Promise<{ jpeg: string; failedCells: number } | null> {
    const args = JSON.stringify([cells, cols, rows, cellW, cellH, quality, labels]);
    return this.evalExpr<{ data: string; failed: number } | null>(`(${MONTAGE})(${args})`, 30_000)
      .then((out) => (out && out.data && out.data.length >= 100 ? { jpeg: out.data, failedCells: out.failed } : null))
      .catch(() => null);
  }

  async fetchSubtitle(url: string): Promise<SubtitleLine[]> {
    const json = await this.evalExpr<unknown>(`(${FETCH_SUBTITLE})(${JSON.stringify(url)})`).catch(() => null);
    return parseSubtitle(json);
  }

  async screenshot(quality: number): Promise<{ jpeg: Uint8Array; title: string; url: string }> {
    const bridge = await this.ensureBridge();
    const png = join(this.opts.dataDir, 'bili-video-pro', 'ego', `shot-${Date.now()}.png`);
    const info = await bridge.call<{ path?: string; url?: string; title?: string }>('screenshot', { path: png.replace(/\\/g, '/') }, 30_000);
    const jpg = png.replace(/\.png$/, '.jpg');
    const qv = Math.max(2, Math.min(31, Math.round(31 - Math.max(0, Math.min(1, quality)) * 29)));
    try {
      // ego only captures PNG; the audience gets JPEG like the Chrome engine.
      const ffmpeg = await resolveFfmpeg(this.opts.cfg.common?.ffmpegPath ?? '', this.cfg.executableFile);
      execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-i', png, '-q:v', String(qv), jpg]);
      return { jpeg: readFileSync(jpg), title: info?.title ?? '', url: info?.url ?? this.lastUrl };
    } finally {
      try { unlinkSync(png); } catch { /* gone */ }
      try { unlinkSync(jpg); } catch { /* gone */ }
    }
  }

  scrollScreens(n: number): Promise<{ y: number; height: number }> {
    return this.evalExpr<{ y: number; height: number }>(`(${SCROLL_SCREENS})(${n})`).catch(() => ({ y: 0, height: 0 }));
  }

  listVideos(opts: { within?: string; exclude?: string; max: number }): Promise<ListEntry[]> {
    return this.evalExpr<ListEntry[]>(`(${LIST_VIDEOS})(${JSON.stringify(opts.within ?? '')}, ${JSON.stringify(opts.exclude ?? '')}, ${opts.max})`).catch(() => []);
  }

  async revealVideo(bvid: string): Promise<boolean> {
    const shown = await this.evalExpr<boolean>(`(${REVEAL_VIDEO})(${JSON.stringify(bvid)})`).catch(() => false);
    if (shown) await new Promise((r) => setTimeout(r, 900));
    return shown;
  }

  async readComments(count: number): Promise<Array<{ user: string; likes: string; text: string }>> {
    await this.evalExpr(`(${SCROLL_TO_COMMENTS})()`).catch(() => {});
    let out: Array<{ user: string; likes: string; text: string }> = [];
    for (let i = 0; i < 15 && !out.length; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      await this.evalExpr(`(${NUDGE_COMMENTS})()`).catch(() => {});
      out = await this.evalExpr<typeof out>(`(${READ_COMMENTS})(${count})`).catch(() => []);
    }
    return out;
  }

  identity(): Promise<{ isLogin: boolean; uname?: string }> {
    return this.evalExpr<{ isLogin: boolean; uname?: string }>(`(${IDENTITY})()`).catch(() => ({ isLogin: false }));
  }

  /* ---------- read-page ---------- */

  async createBrowserContext(): Promise<never> {
    throw new BrowserRefusal('ego 引擎不支持开匿名的后台读网页窗口，读网页会走后台 HTTP 路径');
  }

  async defaultBrowserContext(): Promise<never> {
    throw new BrowserRefusal('ego 引擎暂不支持带登录态的浏览器读网页');
  }
}

/* ------------------------------------------------------------------ */
/* Locating the CLI                                                    */
/* ------------------------------------------------------------------ */

/**
 * Finds the ego-browser command: the configured value first, then PATH, then
 * the known install locations. ego registers `ego-browser` under
 * `%USERPROFILE%\.local/share/ego/active_version_dir` on PATH; a host started
 * before that PATH entry existed still finds it through the install dir.
 */
export function resolveEgoCommand(raw: string | undefined, platform = process.platform, env = process.env, home = process.env.USERPROFILE ?? process.env.HOME ?? ''): string {
  const configured = String(raw ?? '').trim();
  if (configured) return configured;
  const exe = platform === 'win32' ? 'ego-browser.exe' : 'ego-browser';
  const pathDirs = String(env.PATH ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  const roots = platform === 'win32'
    ? [
        join(home, '.local', 'share', 'ego', 'active_version_dir'),
        join(env.ProgramFiles ?? 'C:\\Program Files', 'Citro Labs', 'ego lite', 'Application', 'Current'),
        join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Citro Labs', 'ego lite', 'Application', 'Current'),
      ]
    : [join(home, '.local', 'share', 'ego', 'active_version_dir'), '/Applications/ego lite.app/Contents/MacOS'];
  for (const dir of roots) {
    const candidate = join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  return exe; // let spawn report it on PATH
}
