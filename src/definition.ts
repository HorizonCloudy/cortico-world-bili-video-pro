import { describeTools, type WorldDefinition } from 'cortico/world.ts';
import { BILI_VIDEO_PRO_DEFAULTS, BILI_VIDEO_PRO_ID, type BiliVideoProConfigSection } from './config.ts';
import { BILI_VIDEO_PRO_TOOL_DECLS } from './tools.ts';
import { BiliVideoProWorld } from './world.ts';

export const BILI_VIDEO_PRO: WorldDefinition<BiliVideoProConfigSection> = {
  id: BILI_VIDEO_PRO_ID,
  label: '陪看',
  defaults: () => structuredClone(BILI_VIDEO_PRO_DEFAULTS),
  // ctx.cfg is the live `worlds.bili-video-pro` section: every key is read at use
  create: (ctx) => new BiliVideoProWorld({ cfg: ctx.cfg, timezone: ctx.timezone, dataDir: ctx.dataDir }),
  describe: {
    tools: describeTools(BILI_VIDEO_PRO_TOOL_DECLS, {
      bvp_browser: { zh: '打开或关闭观众看到的 B 站浏览器窗口。', en: 'Opens or closes the bilibili browser window the audience sees.' },
      bvp_open: { zh: '打开一个 B 站视频页、列表里的一条或首页,回执带视频信息。', en: 'Opens a bilibili video, an item from the last list, or the home page, and reports the video details.' },
      bvp_play: { zh: '全屏播放当前视频,之后定时收到画面、字幕和弹幕。', en: 'Plays the current video full screen; frames, subtitles and danmaku then arrive at intervals.' },
      bvp_pause: { zh: '暂停播放。', en: 'Pauses playback.' },
      bvp_seek: { zh: '跳到视频的某一秒,或前后跳一段。', en: 'Jumps to a second in the video, or forward or back by an offset.' },
      bvp_look: { zh: '取当前一帧的大图,可放大局部。', en: 'Takes a large image of the current frame, optionally zoomed into a region.' },
      bvp_quality: { zh: '查看或切换播放画质。', en: 'Shows or changes the playback quality.' },
      bvp_exit: { zh: '退出全屏并暂停,回到可以浏览页面的状态。', en: 'Leaves full screen and pauses, back to browsing the page.' },
      bvp_autonext: { zh: '关掉/打开自动连播（看完自动跳下一个视频的开关）。', en: 'Turns bilibili autoplay-next off or on.' },
      bvp_search: { zh: '搜索 B 站视频,回执是编号的结果列表。', en: 'Searches bilibili and returns a numbered list of results.' },
      bvp_related: { zh: '列出当前视频的相关推荐。', en: "Lists the current video's related recommendations." },
      bvp_comments: { zh: '读取当前视频的评论,热评在前。', en: "Reads the current video's comments, top comments first." },
      bvp_scroll: { zh: '上下滚动当前页面。', en: 'Scrolls the current page up or down.' },
      bvp_snapshot: { zh: '截一张当前窗口的图,带网址和标题。', en: 'Captures the current window with its URL and title.' },
      bvp_read_page: { zh: '读一个网页的正文;先在后台读,读不了再请主人登录。', en: 'Reads a web page in the background and asks the owner to sign in when it cannot.' },
      bvp_inbox: { zh: '读 B 站「回复我的」,带未读数。', en: 'Reads the bilibili "replies to me" feed, with the unread count.' },
      bvp_approve: { zh: '主人批准/拒绝一条待发的评论（评论请示开着时用）。', en: 'The owner approves or rejects a pending comment (when comment approval is on).' },
      bvp_agent: { zh: '【实验性 · 非陪看核心】让 browser-use 代理在陪看窗口里执行一个高层网页任务。', en: '[Experimental, not core to watching] Runs a high-level browser task with the browser-use agent inside the bilibili window.' },
    }),
    events: [
      {
        type: 'bili-video-pro.state',
        description: {
          zh: '浏览器窗口或播放状态变了:窗口开关、操作员换页或暂停继续、播放完、卡住加载与恢复。',
          en: 'The browser window or playback changed: window opened or closed, the operator navigated, paused or resumed, the video ended, or playback stalled or recovered.',
        },
        trigger: 'flush',
      },
      {
        type: 'bili-video-pro.scene',
        description: {
          zh: '观看时定时送来的一张观察帧:这段画面的拼图,以及这段的字幕和视频弹幕。',
          en: 'A periodic observation while watching: a grid of frames from the last stretch, with its subtitles and the video danmaku.',
        },
        trigger: 'debounce',
      },
      {
        type: 'bili-video-pro.selfwatch',
        description: {
          zh: '自己去看完一个视频后的记录:标题、简介、字幕、弹幕、热评,带画面时还有截图。',
          en: 'A self-watch finished: title, description, subtitles, danmaku, top comments, plus frames when enabled.',
        },
        trigger: 'flush',
      },
      {
        type: 'bili-video-pro.share',
        description: {
          zh: '桌宠觉得某个视频有意思、想跟主人说一句时推来的一条(不含链接)。',
          en: 'The pet wants to tell the owner about an interesting video (no link).',
        },
        trigger: 'flush',
      },
      {
        type: 'bili-video-pro.read-page',
        description: {
          zh: '读网页没读成时推来的一条:请桌宠跟主人说清楚要登录/过验证,处理完再读。',
          en: 'A page could not be read: the pet should ask the owner to sign in or pass verification, then retry.',
        },
        trigger: 'flush',
      },
      {
        type: 'bili-video-pro.note',
        description: {
          zh: '自己看完一个视频后推来的提醒:要不要写看片笔记,以及按评论档位引导要不要评论一句。',
          en: 'After a self-watch: a reminder to consider a viewing note and, per comment mode, whether to leave a comment.',
        },
        trigger: 'flush',
      },
      {
        type: 'bili-video-pro.weekly',
        description: {
          zh: '每周一次推来的提醒:翻一眼这周看的,挑三条真能拿出来用的;挑不出来也没事。',
          en: 'Once a week: a reminder to look over what was watched and pick three genuinely useful things, if any.',
        },
        trigger: 'flush',
      },
      {
        type: 'bili-video-pro.interaction',
        description: {
          zh: '有人回评论、@ 或发私信时主动推来:这是别人专门找桌宠说话,大概率要回一句(视频下用 bvp_share 评论,私信用 bvp_dm),只有广告/纯表情/没意义的可跳过。',
          en: 'Pushed when someone replies, @-mentions or sends a DM: the pet should most likely reply (bvp_share comment under the video, bvp_dm for private), skipping only ads/emoji-only/meaningless ones.',
        },
        trigger: 'flush',
      },
    ],
  },
};
