/** Config section `worlds.bili-video-pro`, defaults and the WebUI config group. */
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { WorldSection } from 'cortico/world.ts';

export const BILI_VIDEO_PRO_ID = 'bili-video-pro';

export interface BiliVideoProConfigSection extends WorldSection {
  browser: {
    /** Which browser engine drives the window: Chrome/Edge over CDP, ego lite through its agent CLI, or Playwright. */
    engine: 'chrome' | 'ego' | 'playwright';
    /** Playwright's browser when engine is playwright: Chromium, Firefox or WebKit. */
    playwrightBrowser: 'chromium' | 'firefox' | 'webkit';
    /** Empty: the first Chrome or Edge found in the usual install places. */
    executableFile: string;
    /** The ego-browser command. Empty: PATH, then the ego install directory. */
    egoCommand: string;
    /** The launched browser's profile directory. Empty: `bili-video-pro/browser` in the data directory. */
    profileDir: string;
    /** Attach to a browser already started with --remote-debugging-port instead of launching one. */
    cdpUrl: string;
    windowWidth: number;
    windowHeight: number;
    /** Window position on launch; both 0 leaves it where the browser opens. */
    windowLeft: number;
    windowTop: number;
    /**
     * Host that media segment requests to `upos-*.bilivideo.com` are redirected to, e.g.
     * `upos-hz-mirrorakam.akamaized.net` outside China. Empty: the player's own choice.
     */
    uposHost: string;
  };
  agent: {
    /** Whether bvp_agent is registered. */
    enabled: boolean;
    /** Empty: `python` on Windows, `python3` elsewhere. */
    pythonCommand: string;
    /** browser-use model string; empty uses its default (bu-4.0). */
    model: string;
    /** Model key; empty falls back to BROWSER_USE_API_KEY in the environment. */
    apiKey: string;
    maxSteps: number;
    timeoutMs: number;
  };
  playback: {
    /** Playback not advancing this long while not paused is reported as a stall. */
    stallSec: number;
    /**
     * 2026-12-06：看完刹停开关。true（默认）= 视频看完停住并推"要不要换一个"；
     * false = 不拦连播，自然播完自然跳下一个，每个视频看完只推一条轻量状态。
     */
    stopAtEnd: boolean;
  };
  observe: {
    /** Shortest gap between two observation frames; a longer model round stretches it. */
    minIntervalSec: number;
    /** Frames per second of video the observation aims for; the grid grows with the gap. */
    frameDensity: number;
    /** Grid cap, 1–9. */
    maxFrames: number;
    cellWidth: number;
    cellHeight: number;
    /** Frames sampled from the player per second, the pool the observation picks from. */
    captureFps: number;
    /** Geometric ratio of sampling positions measured back from the newest frame. */
    ratio: number;
    /** dHash Hamming distance under which two frames count as the same picture. */
    dedupeHamming: number;
    /** Mean absolute luma difference (0–255) between successive samples that counts as a cut. */
    cutThreshold: number;
    /** Mean luma (0–255) under which a sample counts as black. */
    blackLuma: number;
    /** JPEG quality 0–1 of frames and grids. */
    jpegQuality: number;
    /** 2026-11-07（学 dsh-see-now）：切点要尖峰、要不应期、要未来帧确认；无切点时靠积分 */
    spikeRatio?: number;
    refractorySec?: number;
    confirmSec?: number;
    confirmReturnHamming?: number;
    integrateThreshold?: number;
  };
  /** The video's own danmaku, loaded from its history as the player does. */
  danmaku: {
    enabled: boolean;
    /** Lines quoted per observation; the rest is counted. */
    maxPerScene: number;
  };
  subtitle: {
    enabled: boolean;
  };
  /** 公共：三个场景都生效。 */
  common: {
    /** 两次看之间至少隔多久（分钟），算的是「任何一次自己看」。 */
    minGapMinutes: number;
    /** 只看不超过这么多分钟的视频；0 = 不限制。 */
    maxVideoMinutes: number;
    /** ffmpeg 可执行文件路径；留空按常见路径和 PATH 找。只给「自己看·有画面」抽帧用。 */
    ffmpegPath: string;
  };
  /** 自己看·只看文字。 */
  selfText: {
    enabled: boolean;
    everyMinutes: number;
    /** 每天最少看几次；0 = 不强制。 */
    dailyMin: number;
    /** 每天最多看几次；0 = 不限制。 */
    dailyMax: number;
    topics: string;
  };
  /** 自己看·连画面一起看。 */
  selfFrames: {
    enabled: boolean;
    everyMinutes: number;
    dailyMin: number;
    dailyMax: number;
    topics: string;
    /** 由桌宠自己决定一次看几帧；关掉就固定按下面的密度算。 */
    autoFrameCount: boolean;
    /** 不自动时按这个密度抽：每秒几帧。 */
    framesPerSecond: number;
    /** 自动时按这个速率封顶：每秒最多几帧。 */
    maxFramesPerSecond: number;
    /** 单次最多几张（硬顶，和速率取小值）。 */
    maxFramesPerWatch: number;
    /** 抽帧高度（p）：默认 480（小汐看着最舒服）；360 省 token，720 更贵。 */
    frameHeight: number;
    /** 临时帧图保留几天（按文件 mtime 清理）；0 = 不清理。默认 7。 */
    frameKeepDays: number;
  };
  /** 特别关注的主人：发现有意思的视频可以分享给他。 */
  owner: {
    /** 主人的 B 站 UID；填了才能 @ 他。 */
    uid: string;
  };
  /** 分享与评论。 */
  share: {
    /** 总开关：关掉后 bvp_share 整个不注册。评论档位见 commentMode。 */
    enabled: boolean;
    /**
     * 评论档位（2026-11-27）：off=不评论；free=自由评论（鱼觉得有意思才评，不追求每条）；must=每看一个视频都评。
     */
    commentMode: 'off' | 'free' | 'must';
    /**
     * 2026-12-02：回复评论的档位（管"别人回复鱼/鱼去回复别人"这类互动，不管自主评论）：
     * off=不回复任何评论；free=自由选择是否回复（默认）；must=每条都必须回复。
     */
    replyMode: 'off' | 'free' | 'must';
    /**
     * 同一线程（同一人的来回对话）最多回复几次，默认 3；0 = 不限。
     * 超限后鱼会向主人吐槽（措辞自己发挥），主人同意才再回。
     */
    replyMaxPerUser: number;
    /** 2026-12-08：评论/回复的写法提示词（用户自定义）——附加到互动通知的引导里，留空用默认。 */
    replyStyleHint: string;
    /** 每天最多评论几条；0 = 不限。同一视频永远最多一条（硬闸，与这里无关）。 */
    dailyComments: number;
    /**
     * 2026-12-02：特定内容才评论。空 = 不做内容匹配，所有视频按档位走。
     * 填关键词/短语（逗号分隔，任一命中即符合）或自然语言描述（如「讲编程的视频」）。
     * 两级匹配：关键词命中（标题/简介/字幕）直接过；没命中才进语义判断，判断「否」的绝不评论。
     */
    commentMatch: string;
    /**
     * 2026-12-02：评论前请示主人。开时鱼想评论先推事件（看了什么/哪里有意思/想评什么），
     * 主人用 bvp_approve 同意后才真正发。
     */
    commentAskOwner: boolean;
    /** 分享时是否在评论里 @ 主人。 */
    mentionOwner: boolean;
  };
  /** 读任意网页：先在后台用 HTTP 读，读不了才考虑浏览器。 */
  readPage: {
    /** 允许在这个窗口里临时打开的站（逗号分隔，用来登录）；不填就只有 bilibili。 */
    loginDomains: string;
    /** 从浏览器回收 cookie 供后台读使用（默认开）。 */
    harvestCookies: boolean;
    /** 关掉后 bvp_read_page 直接拒绝。 */
    enabled: boolean;
    /** 正文最多保留多少字。 */
    maxChars: number;
    /** 一次读取（含跳转、渲染）最多等多久。 */
    timeoutMs: number;
    /** 一开始就带这只浏览器里登录的 cookie 读（默认关）；被登录拦住时程序也会自动再试一次。 */
    useLogin: boolean;
    /** 读网页时顺便把页面里的图取回来（默认开）。 */
    media: string;
    /** 一次最多取几张图。 */
    maxImages: number;
    /** 单张图最多多少字节，超过就不取这张。 */
    maxImageBytes: number;
  };
  /**
   * 读「回复我的」：谁在评论里回了她、@ 了她。
   * 评论的附属能力，默认就开着；不单独成组、不上面板，用户不用调。
   */
  inbox: {
    /** 关掉后 bvp_inbox 不注册，工具列表里就没有这一条。 */
    enabled: boolean;
    /** 一次读取最多等多久。 */
    timeoutMs: number;
    /**
     * 2026-12-02：主动提醒总开关。关（默认）= 不轮询不推事件，鱼要自己 bvp_inbox / bvp_dm 查；
     * 开 = 按 notifyMinutes 轮询、有新回复/私信就推 interaction 事件。
     */
    notify: boolean;
    /** 主动轮询新回复/私信并推事件的间隔（分钟），范围 5-10，默认 10（低频降风险）。 */
    notifyMinutes: number;
  };
  /** 本机结构化日志：只写在数据目录的 logs/ 里，不联网、不上报。 */
  logs: {
    /** 总开关。 */
    enabled: boolean;
    /** info=常规和失败都记；error=只记失败。 */
    minLevel: 'info' | 'error';
  };
}

export const BILI_VIDEO_PRO_DEFAULTS: BiliVideoProConfigSection = {
  enabled: false,
  browser: { engine: 'chrome', playwrightBrowser: 'chromium', executableFile: '', egoCommand: '', profileDir: '', cdpUrl: '', windowWidth: 1280, windowHeight: 720, windowLeft: 0, windowTop: 0, uposHost: '' },
  agent: { enabled: false, pythonCommand: '', model: '', apiKey: '', maxSteps: 12, timeoutMs: 300000 },
  playback: { stallSec: 6, stopAtEnd: true },
  observe: {
    minIntervalSec: 5,
    frameDensity: 0.8,
    maxFrames: 9,
    cellWidth: 854,
    cellHeight: 480,
    captureFps: 2,
    ratio: 0.618,
    dedupeHamming: 6,
    cutThreshold: 40,
    // 2026-11-07 学 dsh-see-now：切点要尖峰、有不应期、要未来帧确认；无切点时靠积分出帧
    spikeRatio: 2.5,
    refractorySec: 0.4,
    confirmSec: 0.5,
    confirmReturnHamming: 6,
    integrateThreshold: 120,
    blackLuma: 16,
    jpegQuality: 0.8,
  },
  danmaku: { enabled: true, maxPerScene: 12 },
  subtitle: { enabled: true },
  common: { minGapMinutes: 60, maxVideoMinutes: 30, ffmpegPath: '' },
  selfText: { enabled: false, everyMinutes: 240, dailyMin: 0, dailyMax: 2, topics: '' },
  selfFrames: {
    enabled: false, everyMinutes: 480, dailyMin: 0, dailyMax: 1, topics: '',
    autoFrameCount: true, framesPerSecond: 0.1, maxFramesPerSecond: 0.1, maxFramesPerWatch: 30,
    frameHeight: 480, frameKeepDays: 7,
  },

  owner: { uid: '' },
  share: { enabled: true, commentMode: 'free', replyMode: 'free', replyMaxPerUser: 3, replyStyleHint: '', dailyComments: 0, commentMatch: '', commentAskOwner: false, mentionOwner: true },
  readPage: {
    enabled: true, maxChars: 8000, timeoutMs: 20000, useLogin: false,
    media: 'none', maxImages: 3, maxImageBytes: 2 * 1024 * 1024,
    loginDomains: 'tieba.baidu.com,zhihu.com,weibo.com',
    harvestCookies: true,
  },
  inbox: { enabled: true, timeoutMs: 15000, notify: false, notifyMinutes: 10 },
  logs: { enabled: true, minLevel: 'info' },
};

const K = `worlds.${BILI_VIDEO_PRO_ID}`;

const HOT = true

/** 公共：三个场景都生效。 */
export const BILI_VIDEO_PRO_CONFIG_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · 公共',
    description: '这三个场景都会用到的项：分享给谁、多久最多看一次、浏览器在哪儿。',
    properties: {
      [`${K}.owner.uid`]: { type: 'string', title: '特别关注的主人（B 站 UID）', 'x-hot': HOT, description: '填 B 站 UID（个人空间地址末尾的数字，不是 QQ 号）。程序会自己查昵称来 @——B 站只认昵称，不认 UID。留空则评论里不带他。' },
      [`${K}.share.enabled`]: { type: 'boolean', title: '允许分享/评论视频', 'x-hot': HOT, description: '关掉后 bvp_share 整个不注册，桌宠也收不到分享提示。' },
      [`${K}.share.commentMode`]: { type: 'string', enum: ['off', 'free', 'must'], title: '评论档位', 'x-hot': HOT, description: '不评论 / 自由评论（觉得有意思才评）/ 每看一个视频必须评论。' },
      [`${K}.share.dailyComments`]: { type: 'integer', title: '每天最多评论几次', minimum: 0, maximum: 50, 'x-suffix': '次', 'x-hot': HOT, description: '0 = 不限。同一视频永远最多一条，与这里无关。' },
      [`${K}.share.commentMatch`]: { type: 'string', title: '只在特定内容下评论（可选）', 'x-hot': HOT, description: '留空 = 不做内容匹配。填关键词（逗号分隔，任一命中即符合）或自然语言描述（如「讲编程的视频」）。先按标题/简介/字幕粗筛，没命中再语义判断，不符合的绝不评论。' },
      [`${K}.share.commentAskOwner`]: { type: 'boolean', title: '评论前先请示主人', 'x-hot': HOT, description: '开时鱼想评论（含回复评论）先推事件说明（看了什么/哪里有意思/想评什么），主人 bvp_approve 同意后才真正发。' },
      [`${K}.share.replyMode`]: { type: 'string', enum: ['off', 'free', 'must'], title: '回复评论档位', 'x-hot': HOT, description: '不回复任何评论 / 自由选择是否回复（默认）/ 每条都必须回复。只管互动回复，不管自主评论。' },
      [`${K}.share.replyMaxPerUser`]: { type: 'integer', title: '同一人最多回复几次', minimum: 0, maximum: 20, 'x-suffix': '次', 'x-hot': HOT, description: '同一个来回对话线程最多回复几次，默认 3；0 = 不限。超限后鱼会向主人吐槽问要不要回。' },
      [`${K}.share.replyStyleHint`]: { type: 'string', title: '回复写法提示词', 'x-hot': HOT, description: '用户自定义：怎么写评论/回复的喜好（如「多用感想、别总结、别车轱辘话」）。留空用默认引导。会附在互动通知里。' },
      [`${K}.share.mentionOwner`]: { type: 'boolean', title: '评论时 @ 主人', 'x-hot': HOT, description: '仅在「允许分享」开着且上面 UID 非空时生效。' },
      [`${K}.inbox.notify`]: { type: 'boolean', title: '新回复/私信主动提醒', 'x-hot': HOT, description: '关（默认）= 不轮询不推事件，想看自己 bvp_inbox / bvp_dm 查；开 = 按下面的间隔轮询并推提醒。' },
      [`${K}.inbox.notifyMinutes`]: { type: 'integer', title: '新回复/私信提醒间隔', minimum: 5, maximum: 10, 'x-suffix': '分钟', 'x-hot': HOT, description: '每隔多久去查一次有没有新回复或私信，有就马上提醒桌宠去回。5-10 分钟之间，太勤容易被 B 站限流。' },
      [`${K}.common.minGapMinutes`]: { type: 'integer', title: '两次自己看至少隔', minimum: 0, maximum: 1440, 'x-suffix': '分钟', 'x-hot': HOT, description: '文字和画面共用这一个间隔，避免两种模式轮流刷。' },
      [`${K}.common.maxVideoMinutes`]: { type: 'integer', title: '最长看多少分钟的视频', minimum: 1, maximum: 600, 'x-suffix': '分钟', 'x-hot': HOT, description: '挑视频时只看不超过这个时长的；0 不设限。搜到的如果都超长，这一轮就跳过。' },
      [`${K}.logs.enabled`]: { type: 'boolean', title: '写本地日志', 'x-hot': HOT, description: '在数据目录的 logs/ 里记一份结构化日志，只给本地巡检用：不联网、不上报、不含视频正文和 cookie。功能悄悄坏掉时能从文件里看出是哪一步。' },
      [`${K}.logs.minLevel`]: { type: 'string', enum: ['info', 'error'], title: '日志记到哪一级', 'x-hot': HOT, description: 'info=正常和失败都记（默认）；error=只记失败。觉得文件长得快就调成 error，改完当时生效。' },
    },
  },
}

/** 浏览器与抽帧：程序、目录、CDN。 */
export const BILI_VIDEO_PRO_BROWSER_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}:browser`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · 浏览器与抽帧',
    description: '浏览器程序、资料目录、接管方式与视频分片 CDN 主机。',
    properties: {
      [`${K}.common.ffmpegPath`]: { type: 'string', title: 'ffmpeg 路径（可选）', description: '留空就用包里自带的那份（2018 年构建，抽 B 站常见的 h264/vp9 够用），不用管。想换成自己电脑上更新的 ffmpeg 才填这里——填了**优先用你填的这条**，填错（文件不存在）会直接报错，不会偷偷退回包内那份。这里填 ffmpeg 的可执行文件路径（也可以填它所在的文件夹）。' },
      [`${K}.browser.engine`]: { type: 'string', enum: ['chrome', 'ego', 'playwright'], title: '浏览器引擎', description: 'chrome=本机 Chrome/Edge（默认）；ego=ego lite 浏览器（需先装好 ego，走它的 agent 接口）；playwright=兼容模式，可跑 Chromium / Firefox / WebKit。ego 模式下「浏览器程序 / 资料目录 / 接管已开的浏览器 / 窗口大小位置」不生效，登录态用 ego 自己的。' },
      [`${K}.browser.playwrightBrowser`]: { type: 'string', enum: ['chromium', 'firefox', 'webkit'], title: '兼容模式的浏览器', description: '引擎选 playwright 时用哪种内核。Firefox / WebKit 需要先运行 npx playwright install firefox webkit；Chromium 默认复用本机 Chrome/Edge。' },
      [`${K}.browser.egoCommand`]: { type: 'string', title: 'ego-browser 命令', description: '留空自动找：PATH → ego 安装目录。引擎选 ego 时才用。' },
      [`${K}.browser.executableFile`]: { type: 'string', title: '浏览器程序', description: '留空自动找 Chrome 或 Edge。只影响「一起看」，且只在 chrome 引擎下生效。' },
      [`${K}.browser.profileDir`]: { type: 'string', title: '浏览器资料目录', description: '留空用数据目录下的 bili-video-pro/browser。只在 chrome 引擎下生效。' },
      [`${K}.browser.cdpUrl`]: { type: 'string', title: '接管已开的浏览器', description: '填调试地址（如 http://127.0.0.1:9333）就不自己启动浏览器。只在 chrome 引擎下生效。' },
      [`${K}.browser.uposHost`]: { type: 'string', title: '视频分片 CDN 主机', description: '填了就把 upos-*.bilivideo.com 的分片请求改到这个主机；留空由播放器自己选。' },
    },
  },
}

/** 浏览器窗口。 */
export const BILI_VIDEO_PRO_BROWSER_WINDOW_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}:browser-window`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · 浏览器窗口',
    description: '「一起看」浏览器窗口的大小与位置。',
    properties: {
      [`${K}.browser.windowWidth`]: { type: 'integer', title: '窗口宽', minimum: 640, maximum: 3840, 'x-suffix': 'px' },
      [`${K}.browser.windowHeight`]: { type: 'integer', title: '窗口高', minimum: 360, maximum: 2160, 'x-suffix': 'px' },
      [`${K}.browser.windowLeft`]: { type: 'integer', title: '窗口左边', minimum: -8192, maximum: 8192, 'x-suffix': 'px', description: '与「窗口上边」都为 0 时不指定位置。' },
      [`${K}.browser.windowTop`]: { type: 'integer', title: '窗口上边', minimum: -8192, maximum: 8192, 'x-suffix': 'px' },
    },
  },
}

/** 自己看·只看文字：标题、简介、评论，不抓画面，最省。 */
export const BILI_VIDEO_PRO_SELF_TEXT_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}:self-text`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · 自己看（只看文字）',
    description: '不开浏览器、不抓画面，只读标题/简介/评论。开销最小。',
    properties: {
      [`${K}.selfText.enabled`]: { type: 'boolean', title: '启用自己看（文字）', 'x-hot': HOT, description: '开着就按间隔自己去看，看完推一条文字事件。' },
      [`${K}.selfText.everyMinutes`]: { type: 'integer', title: '多久看一次', minimum: 10, maximum: 1440, 'x-suffix': '分钟', 'x-hot': HOT },
      [`${K}.selfText.dailyMin`]: { type: 'integer', title: '每天最少几次', minimum: 0, maximum: 50, 'x-suffix': '次', 'x-hot': HOT, description: '0 或留空 = 不强制。设了之后，当天没看够会用排程补上。' },
      [`${K}.selfText.dailyMax`]: { type: 'integer', title: '每天最多几次', minimum: 0, maximum: 100, 'x-suffix': '次', 'x-hot': HOT, description: '0 或留空 = 不限制。文字模式几乎不吃 token，可以放宽。' },
      [`${K}.selfText.topics`]: { type: 'string', title: '看什么方向', 'x-hot': HOT, description: '逗号分隔；留空=按桌宠自己的喜好。' },
    },
  },
}

/** 自己看·连画面一起看：会抽帧作为图片附件，注意 token。 */
export const BILI_VIDEO_PRO_SELF_FRAMES_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}:self-frames`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · 自己看（有画面）',
    description: '抽几帧作为图片附件。实测一张 854×480 约 425～550 token，张数越多越贵。',
    properties: {
      [`${K}.selfFrames.enabled`]: { type: 'boolean', title: '启用自己看（画面）', 'x-hot': HOT, description: '和「只看文字」同时开时，以这个为准。' },
      [`${K}.selfFrames.everyMinutes`]: { type: 'integer', title: '多久看一次', minimum: 10, maximum: 1440, 'x-suffix': '分钟', 'x-hot': HOT },
      [`${K}.selfFrames.dailyMin`]: { type: 'integer', title: '每天最少几次', minimum: 0, maximum: 50, 'x-suffix': '次', 'x-hot': HOT, description: '0 或留空 = 不强制。' },
      [`${K}.selfFrames.dailyMax`]: { type: 'integer', title: '每天最多几次', minimum: 0, maximum: 100, 'x-suffix': '次', 'x-hot': HOT, description: '0 或留空 = 不限制。**注意 token**：实测一张 854×480 约 425～550 token，6 张就是 2.5～3.3k。' },
      [`${K}.selfFrames.topics`]: { type: 'string', title: '看什么方向', 'x-hot': HOT, description: '逗号分隔；留空=按桌宠自己的喜好。' },
    },
  },
}

/** 自己看·抽帧参数。 */
export const BILI_VIDEO_PRO_SELF_FRAMES_EXTRACT_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}:self-frames-extract`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · 自己看（抽帧参数）',
    description: '一次抽几帧、按什么密度抽。',
    properties: {
      [`${K}.selfFrames.autoFrameCount`]: { type: 'boolean', title: '让桌宠自己决定抽几帧', 'x-hot': HOT, description: '开着：按片长定张数（约 90 秒一张，最少 2 张、最多 6 张），短片不浪费、长片不只看开头。关掉：按下面的「每秒抽几帧」固定密度算。' },
      [`${K}.selfFrames.framesPerSecond`]: { type: 'number', title: '每秒抽几帧（不自动时生效）', minimum: 0.01, 'x-suffix': '帧/秒', 'x-hot': HOT, description: '手动密度。0.1 = 每 10 秒一帧；10 分钟视频约 60 张。只在「让桌宠自己抽」关掉时使用。' },
      [`${K}.selfFrames.maxFramesPerSecond`]: { type: 'number', title: '每秒最多几帧（自动时封顶）', minimum: 0.01, 'x-suffix': '帧/秒', 'x-hot': HOT, description: '速率。张数 = min(单次最多几张, 时长 × 这个数)，长视频通常由「单次最多几张」决定。' },
      [`${K}.selfFrames.maxFramesPerWatch`]: { type: 'integer', title: '单次最多几张', minimum: 0, 'x-suffix': '张', 'x-hot': HOT, description: '自动模式：按片长算出的张数不超过这个数（0 或留空 = 6）。关掉「让桌宠自己抽」时：跟「速率 × 时长」取小值，0 或留空 = 只按速率算。一张 854×480 约 425～550 token，放开前想清楚。默认 30。' },
      [`${K}.selfFrames.frameHeight`]: { type: 'integer', title: '抽帧高度', // 运行时就是数字；框架的 FieldSchema 把 enum 声明成 string[]，这里显式转一下，别让 typecheck 红
        enum: [240, 360, 480, 720] as unknown as string[], 'x-suffix': 'p', 'x-hot': HOT, description: '默认 480（她看着最舒服的一档）：认人、认场景、认情绪都够，画面里的小字（游戏 UI、无字幕教程）也比 360 清楚；一张约 480～520 token。想看更细填 720（约贵一倍）；想省填 360（约省四成，但细节糊成一团）。字幕和弹幕是文本接口另拿的，不靠画面清晰度。' },
      [`${K}.selfFrames.frameKeepDays`]: { type: 'integer', title: '抽帧图保留几天', minimum: 0, maximum: 90, 'x-suffix': '天', 'x-hot': HOT, description: '临时 jpg 按修改时间清理，默认 7 天；0 = 不清理。抽帧只是喂给模型的临时图片，发完就没用了；不清理会一直攒（实测一个多月攒到 309 张 / 8.3MB）。' },
    },
  },
}

/** 和主人一起看：观察节奏与拼图。 */
export const BILI_VIDEO_PRO_WATCH_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}:together`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · 和主人一起看',
    description: '浏览器窗口里播放，按间隔送观察帧；观众看到的就是这个窗口。',
    properties: {
      [`${K}.observe.minIntervalSec`]: { type: 'number', title: '观察间隔', minimum: 2, maximum: 120, 'x-suffix': 's', 'x-hot': HOT, description: '两张观察帧之间最短的间隔。' },
      [`${K}.observe.frameDensity`]: { type: 'number', title: '帧密度', minimum: 0.1, maximum: 2, 'x-suffix': '帧/s', 'x-hot': HOT, description: '每秒钟取几帧进拼图；格数 = 间隔 × 密度，封顶在格数上限。' },
      [`${K}.observe.maxFrames`]: { type: 'integer', title: '格数上限', minimum: 1, maximum: 9, 'x-hot': HOT },
      [`${K}.observe.cellWidth`]: { type: 'integer', title: '单格宽', minimum: 160, maximum: 1920, 'x-suffix': 'px' },
      [`${K}.observe.cellHeight`]: { type: 'integer', title: '单格高', minimum: 90, maximum: 1080, 'x-suffix': 'px' },
      [`${K}.observe.captureFps`]: { type: 'number', title: '采样帧率', minimum: 0.5, maximum: 5, 'x-suffix': 'fps', description: '从播放器抽帧进候选池的频率。' },
      [`${K}.observe.ratio`]: { type: 'number', title: '位置公比', minimum: 0.3, maximum: 0.9, 'x-hot': HOT, description: '采样点从最新帧往回按等比排布，0.618 是黄金分割。' },
    },
  },
}

/** 和主人一起看：观察帧画面处理。 */
export const BILI_VIDEO_PRO_WATCH_FRAME_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}:together-frame`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · 一起看（画面处理）',
    description: '观察帧的去重、切换与画质。',
    properties: {
      [`${K}.observe.dedupeHamming`]: { type: 'integer', title: '相同画面阈值', minimum: 0, maximum: 20, 'x-hot': HOT, description: 'dHash 汉明距离小于它的两帧视为同一画面。' },
      [`${K}.observe.cutThreshold`]: { type: 'number', title: '切换阈值', minimum: 5, maximum: 200, 'x-hot': HOT },
      [`${K}.observe.blackLuma`]: { type: 'number', title: '黑场亮度', minimum: 0, maximum: 64, 'x-hot': HOT },
      [`${K}.observe.jpegQuality`]: { type: 'number', title: 'JPEG 质量', minimum: 0.3, maximum: 1, 'x-hot': HOT },
      [`${K}.observe.spikeRatio`]: { type: 'number', title: '切点尖峰倍数', minimum: 1.2, maximum: 6, 'x-hot': HOT, description: '切点要比前后帧高出这么多倍才算换镜头；调低更敏感（容易把前景动当切镜），调高更保守' },
      [`${K}.observe.refractorySec`]: { type: 'number', title: '两刀最短间隔（秒）', minimum: 0, maximum: 3, 'x-hot': HOT, description: '同一处换镜不会连着切两帧' },
      [`${K}.observe.confirmSec`]: { type: 'number', title: '回看确认（秒）', minimum: 0, maximum: 2, 'x-hot': HOT, description: '切点之后这么久内画面若回到旧样子，判成前景在动、不切' },
      [`${K}.observe.confirmReturnHamming`]: { type: 'integer', title: '回看判定距离', minimum: 0, maximum: 20, 'x-hot': HOT, description: '回看时新旧帧相似到这个距离以内就算「回到原画面」' },
      [`${K}.observe.integrateThreshold`]: { type: 'number', title: '无切点时积分阈值', minimum: 20, maximum: 400, 'x-hot': HOT, description: '一镜到底/慢运动的片子，变化累加到这么多才补一帧；调低出图更多' },
    },
  },
}

/** 和主人一起看：弹幕、字幕与卡顿。 */
export const BILI_VIDEO_PRO_WATCH_OVERLAY_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}:together-overlay`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · 一起看（弹幕·字幕·卡顿）',
    description: '写进观察帧的附加信息与卡住判定。',
    properties: {
      [`${K}.danmaku.enabled`]: { type: 'boolean', title: '附视频弹幕', 'x-hot': HOT, description: '把这段的历史弹幕写进观察帧（不是直播弹幕）。' },
      [`${K}.danmaku.maxPerScene`]: { type: 'integer', title: '每张引用弹幕数', minimum: 0, maximum: 60, 'x-hot': HOT },
      [`${K}.subtitle.enabled`]: { type: 'boolean', title: '附字幕', 'x-hot': HOT, description: '有 CC 或 AI 字幕时写进观察帧。' },
      [`${K}.playback.stallSec`]: { type: 'number', title: '卡住判定', minimum: 2, maximum: 60, 'x-suffix': 's', 'x-hot': HOT, description: '播放没推进超过这么久就投一条卡住事件。' },
      [`${K}.playback.stopAtEnd`]: { type: 'boolean', title: '看完停住问换不换', 'x-hot': HOT, description: '开（默认）：视频看完立刻停住，桌宠主动问要不要换一个。关：不拦自动连播，自然跳下一个，每个视频看完只推一条轻量状态。' },
    },
  },
}

/** 读任意网页：bvp_read_page 的开关、篇幅和超时。 */
export const BILI_VIDEO_PRO_READ_PAGE_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}:read-page`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · 读网页',
    description: '让桌宠读任意公开网页的正文。先在后台读，不开浏览器窗口；被登录/验证拦住时才尝试用现成的浏览器，仍然读不到就请主人登录。只读 http/https，内网地址一律拒绝。',
    properties: {
      [`${K}.readPage.enabled`]: { type: 'boolean', title: '允许读网页', 'x-hot': HOT, description: '关掉后 bvp_read_page 直接拒绝，桌宠只读 B 站。' },
      [`${K}.readPage.maxChars`]: { type: 'integer', title: '正文字数上限', minimum: 500, maximum: 30000, 'x-suffix': '字', 'x-hot': HOT, description: '默认 8000。调用时还能再调小，但不能超过这里。' },
      [`${K}.readPage.timeoutMs`]: { type: 'integer', title: '读取超时', minimum: 5000, maximum: 60000, 'x-suffix': 'ms', 'x-hot': HOT, description: '网页这么久还没回话就放弃，回一句人话。默认两万毫秒。' },
      [`${K}.readPage.harvestCookies`]: {
      type: 'boolean', title: '从浏览器回收 cookie', 'x-hot': HOT,
      description: '开着时，窗口里登录过的站（贴吧/知乎等）的 cookie 会被收进本地，关掉窗口也能读；关掉就只用已有的。',
    },
    [`${K}.readPage.loginDomains`]: {
      type: 'string', title: '允许在这个窗口里打开的站', 'x-hot': HOT,
      description: '逗号分隔的域名（例：tieba.baidu.com,zhihu.com）。只有这里列出的站能在那个窗口里打开，用来让主人登录一次。',
    },
    [`${K}.readPage.useLogin`]: { type: 'boolean', title: '一开始就带登录态读网页', 'x-hot': HOT, description: '默认关。关着也能读普通网页；被 403/登录页拦住时，程序会自动拿这只浏览器里该站的 cookie 再试一次。开着则第一次就带 cookie，适合明确要登录的站（贴吧、知乎之类）。贴吧仍可能被人机验证拦住，读不到时她会去请主人处理。' },
    [`${K}.readPage.media`]: {
      type: 'string', enum: ['none', 'images', 'video', 'all'], title: '读网页时取不取图/视频封面', 'x-hot': HOT,
      description: 'none（默认，只给正文）| images（要图）| video（要视频封面）| all。她也能单次用 media 参数指定。',
    },
    [`${K}.readPage.maxImages`]: { type: 'integer', title: '一次最多取几张图', minimum: 1, maximum: 5, 'x-suffix': '张', 'x-hot': HOT, description: '默认 3。超过的候选图不取；一次读页附带的图片总量最多 8 MB。' },
    [`${K}.readPage.maxImageBytes`]: { type: 'integer', title: '单张图大小上限', minimum: 65536, maximum: 8388608, 'x-suffix': '字节', 'x-hot': HOT, description: '默认 2097152（2 MB）。超过上限的那张跳过，不影响正文和其它图。' },
    },
  },
}

/** browser-use Agent 支线：在陪看窗口里跑高层任务。 */
export const BILI_VIDEO_PRO_AGENT_GROUP: ConfigGroup = {
  id: `world:${BILI_VIDEO_PRO_ID}:agent`,
  owner: `world:${BILI_VIDEO_PRO_ID}`,
  schema: {
    type: 'object',
    title: '陪看 · Agent（实验性 · browser-use）',
    description: '实验性内容，不属于陪看核心：让 browser-use 代理在陪看窗口里协助完成任务。需要 Python 3.11+、browser-use 和模型密钥。',
    properties: {
      [`${K}.agent.enabled`]: { type: 'boolean', title: '开启 Agent 能力（实验性）', 'x-hot': HOT, description: '默认关。关掉后 bvp_agent 不注册。只在 chrome / playwright-chromium 引擎下可用（Agent 需要 CDP 地址）。' },
      [`${K}.agent.pythonCommand`]: { type: 'string', title: 'Python 命令', description: '留空自动：Windows 用 python，其它系统用 python3。' },
      [`${K}.agent.model`]: { type: 'string', title: '模型', description: 'browser-use 的模型名（如 bu-4.0-mini）。留空用它默认的 bu-4.0。' },
      [`${K}.agent.apiKey`]: { type: 'string', title: '模型密钥', 'x-hot': HOT, description: 'Browser Use 的 API Key（bu_...）。留空则读环境变量 BROWSER_USE_API_KEY。' },
      [`${K}.agent.maxSteps`]: { type: 'integer', title: '最多几步', minimum: 1, maximum: 50, 'x-suffix': '步', description: '一次 Agent 任务的动作上限，默认 12。' },
      [`${K}.agent.timeoutMs`]: { type: 'integer', title: '超时', minimum: 10000, maximum: 1800000, 'x-suffix': '毫秒', description: '一次 Agent 任务最多跑多久，默认 300000（5 分钟），超时会被终止。' },
    },
  },
}

/** 兼容旧引用：主组仍叫这个名字。 */
export const BILI_VIDEO_PRO_CONFIG_GROUPS: ConfigGroup[] = [
  BILI_VIDEO_PRO_CONFIG_GROUP,
  BILI_VIDEO_PRO_BROWSER_GROUP,
  BILI_VIDEO_PRO_BROWSER_WINDOW_GROUP,
  BILI_VIDEO_PRO_SELF_TEXT_GROUP,
  BILI_VIDEO_PRO_SELF_FRAMES_GROUP,
  BILI_VIDEO_PRO_SELF_FRAMES_EXTRACT_GROUP,
  BILI_VIDEO_PRO_WATCH_GROUP,
  BILI_VIDEO_PRO_WATCH_FRAME_GROUP,
  BILI_VIDEO_PRO_WATCH_OVERLAY_GROUP,
  BILI_VIDEO_PRO_READ_PAGE_GROUP,
  BILI_VIDEO_PRO_AGENT_GROUP,
]
