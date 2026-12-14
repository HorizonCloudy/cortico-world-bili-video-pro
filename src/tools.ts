/**
 * Tool declarations; `BiliVideoProWorld.tools()` binds the handlers. Every tool acts on the
 * visible browser window: the audience sees the same page the receipts describe.
 */
import type { ToolDef } from 'cortico/core/types.ts';

type Decl = Omit<ToolDef, 'handler'>;

export const BILI_VIDEO_PRO_TOOL_DECLS: readonly Decl[] = [
  {
    name: 'bvp_watch_now',
    description: '自己看一个视频，不开浏览器窗口。',
    tags: ['act'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['text', 'frames'], description: 'text=纯文字省 token，frames=带画面；省略按配置' },
        frames: { type: 'integer', minimum: 1, description: '这次几张，受配置上限' },
        bvid: { type: 'string', description: '直接看这条 BV 号' },
        force: { type: 'boolean', description: '看过的视频默认拦下（同 BV/同标题都算看过）；真想重看传 true' },
        keyword: { type: 'string', description: '按此词搜索' },
        fromSec: { type: 'number', minimum: 0, description: '起始秒，仅 frames 生效' },
        toSec: { type: 'number', minimum: 0, description: '结束秒，省略到片尾' },
        cells: { type: 'integer', minimum: 1, maximum: 9, description: '抽几格，默认 3' },
        question: {
          type: 'string',
          description:
            '这次要看懂的具体问题（必填）。没带它又没定过问题的，不给看；定过之后 7 天内的自动看片沿用。',
        },
      },
      required: [],
    },
  },
  {
    name: 'bvp_share',
    description: '分享给主人：发评论、桌面提示；自主评论别每条都发。root 给了 = 回复别人的那条评论（不受档位/每视频一条限制，互动随时可以回）。',
    tags: ['speak'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['comment', 'history'], description: '默认 comment=发评论；history=查自己评过什么（回复旧 @ 前先查避免重复），此时 bvid/text 不用填' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'action=history 时查最近几条，默认 20' },
        bvid: { type: 'string', description: '要分享的 BV 号' },
        text: { type: 'string', description: '评论正文，一两句口语，别带链接' },
        root: { type: 'integer', minimum: 1, description: '要回复的评论的 rpid（bvp_comments/bvp_inbox 回执里有）——给了就是回复那条，不是自己发一条新评论' },
        replyTo: { type: 'string', description: '被回复人的昵称（吐槽/请示文案里会提到他），不知道就填他的名字' },
        rootThread: { type: 'integer', minimum: 1, description: '这条对话串根评论的 rpid（如果回的是回复的回复，root 是那条回复、rootThread 是整串的根）。同一线程的来回次数按 rootThread 算；不知道就填 root' },
        image: { type: 'string', description: '附图绝对路径，只一张' },
        mention: { type: 'boolean', description: '评论是否 @ 主人，默认 false' },
        comment: { type: 'boolean', description: '是否发评论，默认 true' },
        tell: { type: 'boolean', description: '是否桌面提示，默认 true' },
      },
      required: [],
    },
  },
  {
    name: 'bvp_browser',
    tags: ['act'],
    description: '开关观众看到的 B 站窗口；开关时推事件。',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['open', 'close'] } }, required: ['action'] },
  },
  {
    name: 'bvp_open',
    tags: ['act'],
    description: '打开页面，不自动播放；回执带标题、UP 主、时长、字幕。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'BV 号、网址或上次列表序号，省略回首页' },
        p: { type: 'integer', minimum: 1, description: '分 P 序号，默认 1' },
      },
      required: [],
    },
  },
  {
    name: 'bvp_play',
    tags: ['act'],
    description: '播放并网页全屏；之后按间隔收到观察帧（画面+字幕+弹幕）。',
    parameters: { type: 'object', properties: { fromSec: { type: 'number', minimum: 0, description: '从此秒开始，省略则当前位置' } }, required: [] },
  },
  {
    name: 'bvp_pause',
    tags: ['act'],
    description: '暂停；观察帧停止，画面停住。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bvp_seek',
    tags: ['act'],
    description: '跳到某秒（绝对或相对），继续播放。',
    parameters: {
      type: 'object',
      properties: {
        toSec: { type: 'number', minimum: 0, description: '绝对位置，秒' },
        bySec: { type: 'number', description: '相对秒数，负数往回' },
      },
      required: [],
    },
  },
  {
    name: 'bvp_look',
    tags: ['read', 'snapshot'],
    description: '取当前帧大图，可放大区域；给 fromSec/toSec 只抽那段，不影响播放。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', minimum: 0, maximum: 1, description: '左上角 x，0–1 比例' },
        y: { type: 'number', minimum: 0, maximum: 1, description: '左上角 y，0–1 比例' },
        width: { type: 'number', minimum: 0.05, maximum: 1, description: '区域宽，0–1 比例' },
        height: { type: 'number', minimum: 0.05, maximum: 1, description: '区域高，0–1 比例' },
        fromSec: { type: 'number', minimum: 0, description: '起始秒' },
        toSec: { type: 'number', minimum: 0, description: '结束秒，省略到片尾' },
        cells: { type: 'integer', minimum: 1, maximum: 9, description: '抽几格，默认 3' },
      },
      required: [],
    },
  },
  {
    name: 'bvp_autonext',
    tags: ['write'],
    description: '关掉/打开 B 站的自动连播（一个视频看完自动跳下一个的开关）。看完想让主人决定换不换就先关掉；on=false 关、on=true 开。',
    parameters: {
      type: 'object',
      properties: {
        on: { type: 'boolean', description: 'true=开启自动连播，false=关掉（默认 false）' },
      },
      required: [],
    },
  },
  {
    name: 'bvp_quality',
    tags: ['act', 'read'],
    description: '看或改画质：省略列档位，给 level 则切换；卡顿降档。',
    parameters: { type: 'object', properties: { level: { type: 'string', description: '档位名片段如 720P；省略只看' } }, required: [] },
  },
  {
    name: 'bvp_exit',
    tags: ['act'],
    description: '退网页全屏并暂停，回到浏览状态。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bvp_search',
    tags: ['act', 'read'],
    description: '搜 B 站视频，回执编号列表；bvp_open 按编号打开。',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '搜索词' },
        page: { type: 'integer', minimum: 1, description: '第几页，默认 1' },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'bvp_related',
    tags: ['read'],
    description: '相关推荐编号；bvp_open 按编号打开。窗口没开时只调接口，不弹窗口。',
    parameters: {
      type: 'object',
      properties: {
        bvid: { type: 'string', description: '哪个视频的相关推荐（不给就用当前打开的那条）' },
        open: { type: 'boolean', description: '要不要真的打开窗口（默认 false）' },
      },
      required: [],
    },
  },
  {
    name: 'bvp_comments',
    tags: ['act', 'read'],
    description: '滚到评论区读已加载评论，热评在前，含楼主、点赞、正文。',
    parameters: { type: 'object', properties: { count: { type: 'integer', minimum: 1, maximum: 50, description: '最多几条，默认 15' } }, required: [] },
  },
  {
    name: 'bvp_scroll',
    tags: ['act'],
    description: '滚页面，单位屏，正数向下。',
    parameters: { type: 'object', properties: { screens: { type: 'number', minimum: -10, maximum: 10, description: '几屏，默认 1' } }, required: [] },
  },
  {
    name: 'bvp_snapshot',
    tags: ['read', 'snapshot'],
    description: '截当前窗口，带网址和标题。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bvp_read_page',
    tags: ['read'],
    description: '读网页正文（含标题、最终地址），可带图（≤3 张）和视频封面，视频不下载；先后台读不开窗，被登录/验证拦住时窗口开着才用临时页签，失败则推 read-page 事件请主人登录。只读公网 http/https。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', description: '完整网址，须带 http:// 或 https://' },
        maxChars: { type: 'integer', minimum: 200, maximum: 30000, description: '正文最多多少字，默认按配置（8000），上限 30000' },
        asLogin: { type: 'boolean', description: '本次一开始就带该站 cookie 读（必要时开窗），覆盖配置；不传则先匿名后台读' },
      },
      required: ['url'],
    },
  },
  {
    name: 'bvp_dm',
    tags: ['read', 'write'],
    description:
      'B 站私信：action=list 看谁发过私信（带未读）；action=read + talkerId 读这段对话；'
      + 'action=send + talkerId + text 回一条。**不用开浏览器窗口**，后台走接口；看到私信自己看、自己回，不用人转。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'send'], description: '缺省 list' },
        talkerId: { type: 'integer', minimum: 1, description: '对方 UID（list 里回执会写）' },
        text: { type: 'string', maxLength: 300, description: '回复正文（action=send 时必填，≤300 字）' },
        max: { type: 'integer', minimum: 1, maximum: 20, description: 'list/read 最多几条，默认 5 / 20' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bvp_inbox',
    tags: ['read'],
    description: '读「回复我的」：评论、@、点赞，带未读数；需登录，不开窗也能读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        max: { type: 'integer', minimum: 1, maximum: 30, description: '最多几条，默认 10' },
      },
      required: [],
    },
  },
  {
    name: 'bvp_approve',
    tags: ['write'],
    description:
      '主人批准一条待发的评论（commentAskOwner 开着时用）：鱼想评论会先请示并登记，'
      + '主人同意后用这条放行，评论才会真正发出去。action=reject 拒绝并清掉这条待发。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['approve', 'reject', 'list'], description: '缺省 approve；list 看待批的有哪几条' },
        bvid: { type: 'string', description: '要批准/拒绝的那条评论对应的 BV 号（list 回执里有）' },
      },
      required: [],
    },
  },
  {
    name: 'bvp_agent',
    tags: ['act'],
    description:
      '【实验性 · 非陪看核心】让 browser-use 代理在陪看窗口里执行一个高层网页任务（如「在 B 站搜索并打开最新一条鲸鱼娘视频」）。'
      + '需要先在设置里开启 Agent 能力、配好 browser-use 和模型密钥；只在 chrome / playwright-chromium 引擎下可用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: { type: 'string', description: '用大白话描述要在浏览器里完成的事' },
        maxSteps: { type: 'integer', minimum: 1, maximum: 50, description: '最多几步，受配置上限' },
      },
      required: ['task'],
    },
  },
];
