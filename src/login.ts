/**
 * Bilibili sign-in and the cookie jar it fills. Two ways in, one store:
 * - the QR flow, straight from the web API: `qrcode/generate` gives a URL to encode and a key;
 *   `qrcode/poll` with that key answers 86101 (not scanned), 86090 (scanned, not confirmed),
 *   86038 (expired) or 0 with the session cookies in `Set-Cookie`;
 * - the browser window: whatever the owner signed in with there is read back out of the
 *   profile (`merge`), so one login in the window is enough.
 * Cookies live in `<dataDir>/bili-video-pro/cookies.json`, a list of DevTools
 * `Network.setCookies` entries, and are injected into every page the World opens.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const GENERATE_URL = 'https://passport.bilibili.com/x/passport-login/web/qrcode/generate';
const POLL_URL = 'https://passport.bilibili.com/x/passport-login/web/qrcode/poll';
const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** The QR code is valid this long on the bilibili side. */
export const QR_LIFETIME_MS = 180_000;
const POLL_MS = 2000;
const BILI_DOMAIN = 'bilibili.com';
/** Where the World sends api.bilibili.com its cookies. */
const API_HOST = 'api.bilibili.com';

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  /** Unix seconds; absent for session cookies. */
  expires?: number;
}

export type QrStatus = 'none' | 'pending' | 'scanned' | 'authorized' | 'expired' | 'error';

export interface QrState {
  status: QrStatus;
  /** Text to encode while pending or scanned. */
  qrText?: string;
  startedAt?: string;
  detail?: string;
}

export interface Identity {
  isLogin: boolean;
  uname?: string;
  mid?: number;
}

export class CookieJar {
  constructor(private readonly file: string) {}

  load(): StoredCookie[] {
    if (!existsSync(this.file)) return [];
    const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
    return Array.isArray(raw) ? (raw as StoredCookie[]) : [];
  }

  save(cookies: readonly StoredCookie[]): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(cookies, null, 1));
    renameSync(tmp, this.file);
  }

  clear(): void {
    if (existsSync(this.file)) writeFileSync(this.file, '[]');
  }

  get path(): string { return this.file; }

  /**
   * Takes what the browser has. `replace` is for a deliberate "take it from the browser":
   * Bilibili cookies the browser no longer holds go away, so signing out there signs the jar out
   * too. Otherwise this only adds and overwrites — a QR sign-in that has not reached the window
   * yet must not be wiped by the window's older cookies.
   */
  merge(incoming: readonly StoredCookie[], opts: { replace?: boolean } = {}): void {
    if (!incoming.length) return;
    const key = (c: StoredCookie) => `${c.name}\u0000${c.domain}\u0000${c.path}`;
    const fresh = new Set(incoming.map(key));
    // 2026-10-30 修：以前只对 bilibili 去重，非 bilibili 的每次回收都往上叠
    // （jar 涨到 45603 条、passport/msn 24099 条）。现在所有域名都按 key 覆盖。
    const kept = this.load().filter((c) => {
      if (fresh.has(key(c))) return false; // 新值覆盖旧值（所有域名）
      if (opts.replace && isBiliDomain(c.domain)) return false; // 整体替换时 bili 里没出现的丢掉
      return true;
    });
    this.save([...kept, ...incoming]);
  }

  /**
   * 只留下 bilibili 和白名单域名的 cookie（2026-10-30 加）。
   * 回收范围收窄之后，之前误收进来的 passer-by 站（msn.cn / 网易云 / passport.baidu.com）要清掉。
   */
  keepDomains(allow: readonly string[]): number {
    const before = this.load();
    const after = before.filter((c) => wantsCookieDomain(c.domain, allow));
    if (after.length !== before.length) this.save(after);
    return before.length - after.length;
  }

  /** `name=value; ...` for the cookies a request to api.bilibili.com would carry. */
  /**
   * `name=value; ...` for any host（2026-10-30 加）。
   * 后台读非 bilibili 的站时用它：收回来的贴吧/知乎 cookie 也能带上。
   */
  headerFor(host: string): string {
    const target = String(host || '').toLowerCase();
    if (!target) return '';
    const seen = new Set<string>();
    const parts: string[] = [];
    for (const c of this.load()) {
      if (!appliesTo(c, target) || seen.has(c.name)) continue;
      seen.add(c.name);
      parts.push(`${c.name}=${c.value}`);
    }
    return parts.join('; ');
  }

  header(): string {
    const seen = new Set<string>();
    const parts: string[] = [];
    for (const c of this.load()) {
      if (!appliesTo(c, API_HOST) || seen.has(c.name)) continue;
      seen.add(c.name);
      parts.push(`${c.name}=${c.value}`);
    }
    return parts.join('; ');
  }

  /** The SESSDATA value, or '' when signed out; a change means a different sign-in. */
  session(): string {
    return this.load().find((c) => c.name === 'SESSDATA')?.value ?? '';
  }

  /** When the SESSDATA cookie expires, if the jar says. */
  expiresAt(): Date | null {
    const s = this.load().find((c) => c.name === 'SESSDATA');
    return s?.expires ? new Date(s.expires * 1000) : null;
  }
}

function isBiliDomain(domain: string): boolean {
  return domain.replace(/^\./, '').toLowerCase() === BILI_DOMAIN || domain.toLowerCase().endsWith(`.${BILI_DOMAIN}`);
}

/**
 * Whether a cookie domain belongs in the harvest: Bilibili's own (bilibili.com,
 * b23.tv) or one of the allowed sites. Parent domains are kept too (tieba needs
 * .baidu.com's BAUID, not only tieba.baidu.com's).
 */
export function wantsCookieDomain(domain: string, allow: readonly string[]): boolean {
  const host = domain.replace(/^\./, '').toLowerCase();
  if (/(^|\.)bilibili\.com$/.test(host) || /(^|\.)b23\.tv$/.test(host)) return true;
  return allow.some((d) => {
    const want = String(d).replace(/^\./, '').trim().toLowerCase();
    if (!want) return false;
    return host === want || host.endsWith(`.${want}`) || want.endsWith(`.${host}`);
  });
}

/** Would a request to `host` carry this cookie? (The jar only ever holds Bilibili's.) */
function appliesTo(cookie: StoredCookie, host: string): boolean {
  const domain = cookie.domain.replace(/^\./, '').toLowerCase();
  return host === domain || host.endsWith(`.${domain}`);
}

/** What CDP reports about one cookie; a subset of `Network.Cookie` and DevTools' own shape. */
export interface DevtoolsCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  /** Unix seconds; -1 or absent for a session cookie. */
  expires?: number;
}

/**
 * One browser cookie in the jar's shape; null for anything that does not belong there (another
 * site, an empty name, a cookie Chrome already treats as gone).
 */
/**
 * 和 cookieFromDevtools 一样，但**不限定 bilibili 域名**（2026-10-30 加）。
 * 用途：从浏览器回收 cookie 时，贴吧/知乎这类第三方站的登录态也要留住，
 * 否则「主人在窗口里登录一次、之后后台读」永远拿不到 cookie。
 * 只校验 name/domain/过期，其余照旧。
 */
export function cookieFromDevtoolsAny(c: DevtoolsCookie, nowSec = Date.now() / 1000): StoredCookie | null {
  if (!c.name || !c.domain) return null;
  if (typeof c.expires === 'number' && c.expires > 0 && c.expires <= nowSec) return null;
  return {
    name: c.name,
    value: c.value,
    domain: c.domain.startsWith('.') ? c.domain : `.${c.domain}`,
    path: c.path || '/',
    secure: c.secure !== false,
    httpOnly: c.httpOnly === true,
    ...(typeof c.expires === 'number' && c.expires > 0 ? { expires: c.expires } : {}),
  };
}

export function cookieFromDevtools(c: DevtoolsCookie, nowSec = Date.now() / 1000): StoredCookie | null {
  if (!c.name || !c.domain || !isBiliDomain(c.domain)) return null;
  if (typeof c.expires === 'number' && c.expires > 0 && c.expires <= nowSec) return null;
  return {
    name: c.name,
    value: c.value,
    domain: c.domain.startsWith('.') ? c.domain : `.${c.domain}`,
    path: c.path || '/',
    secure: c.secure !== false,
    httpOnly: c.httpOnly === true,
    ...(typeof c.expires === 'number' && c.expires > 0 ? { expires: c.expires } : {}),
  };
}

/** Parses one `Set-Cookie` header value into a stored cookie for `.bilibili.com`. */
export function parseSetCookie(line: string): StoredCookie | null {
  const [pair, ...attrs] = line.split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  const out: StoredCookie = { name, value, domain: '.bilibili.com', path: '/', secure: true, httpOnly: false };
  for (const a of attrs) {
    const [k, v = ''] = a.trim().split('=');
    const key = k.toLowerCase();
    if (key === 'domain' && v) out.domain = v.startsWith('.') ? v : `.${v}`;
    else if (key === 'path' && v) out.path = v;
    else if (key === 'httponly') out.httpOnly = true;
    else if (key === 'expires' && v) { const t = Date.parse(v); if (Number.isFinite(t)) out.expires = Math.floor(t / 1000); }
    else if (key === 'max-age' && v) { const n = Number(v); if (Number.isFinite(n)) out.expires = Math.floor(Date.now() / 1000) + n; }
  }
  return out;
}

/** Cookies named in the confirm URL's query (`SESSDATA`, `bili_jct`, `DedeUserID`...), used when `Set-Cookie` is absent. */
export function cookiesFromConfirmUrl(url: string): StoredCookie[] {
  let u: URL;
  try { u = new URL(url); } catch { return []; }
  const wanted = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'];
  const out: StoredCookie[] = [];
  for (const name of wanted) {
    const v = u.searchParams.get(name);
    if (v) out.push({ name, value: v, domain: '.bilibili.com', path: '/', secure: true, httpOnly: name === 'SESSDATA', expires: Math.floor(Date.now() / 1000) + 180 * 86400 });
  }
  return out;
}

export interface QrLoginOptions {
  jar: CookieJar;
  onChange?: (state: QrState) => void;
  fetchImpl?: typeof fetch;
}

/** One QR sign-in attempt at a time; `start()` replaces a running one. */
export class QrLogin {
  private state: QrState = { status: 'none' };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private key = '';
  private readonly f: typeof fetch;

  constructor(private readonly opts: QrLoginOptions) {
    this.f = opts.fetchImpl ?? fetch;
    if (opts.jar.load().some((c) => c.name === 'SESSDATA')) this.state = { status: 'authorized' };
  }

  get current(): QrState { return this.state; }

  private set(next: QrState): void {
    this.state = next;
    this.opts.onChange?.(next);
  }

  async start(): Promise<QrState> {
    this.stopPolling();
    try {
      const r = await this.f(GENERATE_URL, { headers: { 'user-agent': UA } });
      const j = await r.json() as { code?: number; data?: { url?: string; qrcode_key?: string }; message?: string };
      if (j.code !== 0 || !j.data?.url || !j.data.qrcode_key) throw new Error(j.message || `generate 返回 code ${j.code}`);
      this.key = j.data.qrcode_key;
      this.set({ status: 'pending', qrText: j.data.url, startedAt: new Date().toISOString() });
      this.schedule();
    } catch (err) {
      this.set({ status: 'error', detail: `取二维码失败:${(err as Error).message}` });
    }
    return this.state;
  }

  logout(): void {
    this.stopPolling();
    this.opts.jar.clear();
    this.set({ status: 'none' });
  }

  stop(): void { this.stopPolling(); }

  private stopPolling(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    this.timer = setTimeout(() => { void this.poll(); }, POLL_MS);
    this.timer.unref?.();
  }

  private async poll(): Promise<void> {
    this.timer = null;
    if (this.state.status !== 'pending' && this.state.status !== 'scanned') return;
    try {
      const r = await this.f(`${POLL_URL}?qrcode_key=${encodeURIComponent(this.key)}`, { headers: { 'user-agent': UA } });
      const j = await r.json() as { code?: number; data?: { code?: number; message?: string; url?: string } };
      const code = j.data?.code;
      if (code === 0) {
        const fromHeaders = (r.headers.getSetCookie?.() ?? []).map(parseSetCookie).filter((c): c is StoredCookie => !!c);
        const cookies = fromHeaders.length ? fromHeaders : cookiesFromConfirmUrl(j.data?.url ?? '');
        if (!cookies.some((c) => c.name === 'SESSDATA')) throw new Error('确认成功但响应里没有 SESSDATA');
        const kept = this.opts.jar.load().filter((c) => !cookies.some((n) => n.name === c.name));
        this.opts.jar.save([...kept, ...cookies]);
        this.set({ status: 'authorized' });
        return;
      }
      if (code === 86038) { this.set({ status: 'expired', detail: '二维码已过期,重新生成一个。' }); return; }
      if (code === 86090 && this.state.status !== 'scanned') this.set({ ...this.state, status: 'scanned', detail: '已扫码,在手机上确认登录。' });
      if (this.state.startedAt && Date.now() - Date.parse(this.state.startedAt) > QR_LIFETIME_MS) { this.set({ status: 'expired', detail: '二维码已过期,重新生成一个。' }); return; }
      this.schedule();
    } catch (err) {
      this.set({ status: 'error', detail: `轮询失败:${(err as Error).message}` });
    }
  }

  /** Who the jar signs in as, by the nav endpoint; network errors come back as `isLogin: false` with a detail. */
  async whoami(): Promise<Identity & { detail?: string }> {
    const cookie = this.opts.jar.header();
    if (!cookie) return { isLogin: false };
    try {
      const r = await this.f(NAV_URL, { headers: { cookie, 'user-agent': UA, referer: 'https://www.bilibili.com/' } });
      const j = await r.json() as { data?: { isLogin?: boolean; uname?: string; mid?: number } };
      return { isLogin: j.data?.isLogin === true, uname: j.data?.uname, mid: j.data?.mid };
    } catch (err) {
      return { isLogin: false, detail: (err as Error).message };
    }
  }
}
